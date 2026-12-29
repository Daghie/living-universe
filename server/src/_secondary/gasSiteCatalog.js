"use strict";

// Owner-approved total finite deposit ranking. Frozen CCP public average prices,
// 2 October 2026; these are estimates, never a promised sale price.
const PRICE_SNAPSHOT = "2026-10-02T00:43:46.834Z";
const GAS_ITEMS = [
  {
    "name": "Amber Cytoserocin",
    "typeID": 25268,
    "volume": 10,
    "averagePrice": 39741.11
  },
  {
    "name": "Golden Cytoserocin",
    "typeID": 25273,
    "volume": 10,
    "averagePrice": 53344.38
  },
  {
    "name": "Viridian Cytoserocin",
    "typeID": 25274,
    "volume": 10,
    "averagePrice": 65668.94
  },
  {
    "name": "Celadon Cytoserocin",
    "typeID": 25275,
    "volume": 10,
    "averagePrice": 29692.74
  },
  {
    "name": "Malachite Cytoserocin",
    "typeID": 25276,
    "volume": 10,
    "averagePrice": 127362.1
  },
  {
    "name": "Lime Cytoserocin",
    "typeID": 25277,
    "volume": 10,
    "averagePrice": 45612.64
  },
  {
    "name": "Vermillion Cytoserocin",
    "typeID": 25278,
    "volume": 10,
    "averagePrice": 28174.3
  },
  {
    "name": "Azure Cytoserocin",
    "typeID": 25279,
    "volume": 10,
    "averagePrice": 25148.95
  },
  {
    "name": "Amber Mykoserocin",
    "typeID": 28694,
    "volume": 10,
    "averagePrice": 85379
  },
  {
    "name": "Azure Mykoserocin",
    "typeID": 28695,
    "volume": 10,
    "averagePrice": 53340.43
  },
  {
    "name": "Celadon Mykoserocin",
    "typeID": 28696,
    "volume": 10,
    "averagePrice": 87091.66
  },
  {
    "name": "Golden Mykoserocin",
    "typeID": 28697,
    "volume": 10,
    "averagePrice": 96671.64
  },
  {
    "name": "Lime Mykoserocin",
    "typeID": 28698,
    "volume": 10,
    "averagePrice": 80766.37
  },
  {
    "name": "Malachite Mykoserocin",
    "typeID": 28699,
    "volume": 10,
    "averagePrice": 88646.67
  },
  {
    "name": "Vermillion Mykoserocin",
    "typeID": 28700,
    "volume": 10,
    "averagePrice": 80698.63
  },
  {
    "name": "Viridian Mykoserocin",
    "typeID": 28701,
    "volume": 10,
    "averagePrice": 93387.23
  },
  {
    "name": "Fullerite-C50",
    "typeID": 30370,
    "volume": 1,
    "averagePrice": 4519.83
  },
  {
    "name": "Fullerite-C60",
    "typeID": 30371,
    "volume": 1,
    "averagePrice": 4329.81
  },
  {
    "name": "Fullerite-C70",
    "typeID": 30372,
    "volume": 1,
    "averagePrice": 7810.06
  },
  {
    "name": "Fullerite-C72",
    "typeID": 30373,
    "volume": 2,
    "averagePrice": 6794.11
  },
  {
    "name": "Fullerite-C84",
    "typeID": 30374,
    "volume": 2,
    "averagePrice": 8753.24
  },
  {
    "name": "Fullerite-C28",
    "typeID": 30375,
    "volume": 2,
    "averagePrice": 11476.51
  },
  {
    "name": "Fullerite-C32",
    "typeID": 30376,
    "volume": 5,
    "averagePrice": 19931.41
  },
  {
    "name": "Fullerite-C320",
    "typeID": 30377,
    "volume": 5,
    "averagePrice": 33407.82
  },
  {
    "name": "Fullerite-C540",
    "typeID": 30378,
    "volume": 10,
    "averagePrice": 55936.58
  }
];
const SITE_ROWS = [
  {
    "dungeonID": 1351,
    "name": "Moth Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25273": 2000
    }
  },
  {
    "dungeonID": 1352,
    "name": "Rocky Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25268": 2000
    }
  },
  {
    "dungeonID": 1353,
    "name": "Thick Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25275": 2000
    }
  },
  {
    "dungeonID": 1354,
    "name": "Frosty Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25274": 2000
    }
  },
  {
    "dungeonID": 1355,
    "name": "Crab Spider Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25276": 2000
    }
  },
  {
    "dungeonID": 1356,
    "name": "Vaporous Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25278": 2000
    }
  },
  {
    "dungeonID": 1357,
    "name": "Cheetah Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25277": 2000
    }
  },
  {
    "dungeonID": 1358,
    "name": "Snowy Owl Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25279": 2000
    }
  },
  {
    "dungeonID": 1359,
    "name": "Lion Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25273": 6000
    }
  },
  {
    "dungeonID": 1360,
    "name": "Spacious Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25268": 6000
    }
  },
  {
    "dungeonID": 1361,
    "name": "Peacock Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25275": 6000
    }
  },
  {
    "dungeonID": 1362,
    "name": "Hidden Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25276": 6000
    }
  },
  {
    "dungeonID": 1363,
    "name": "Wispy Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25278": 6000
    }
  },
  {
    "dungeonID": 1364,
    "name": "Duo Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25277": 6000
    }
  },
  {
    "dungeonID": 1365,
    "name": "Murky Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25279": 6000
    }
  },
  {
    "dungeonID": 1366,
    "name": "Gaseous Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25273": 18000
    }
  },
  {
    "dungeonID": 1367,
    "name": "Shimmering Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25268": 18000
    }
  },
  {
    "dungeonID": 1368,
    "name": "Massive Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25275": 14224
    }
  },
  {
    "dungeonID": 1369,
    "name": "Pale Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25274": 6000
    }
  },
  {
    "dungeonID": 1370,
    "name": "Polar Bear Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25274": 18000
    }
  },
  {
    "dungeonID": 1371,
    "name": "Hazy Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25276": 18000
    }
  },
  {
    "dungeonID": 1372,
    "name": "Red Dragonfly Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25278": 18000
    }
  },
  {
    "dungeonID": 1373,
    "name": "Leopard Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25277": 18000
    }
  },
  {
    "dungeonID": 1374,
    "name": "Arctic Fox Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25279": 18000
    }
  },
  {
    "dungeonID": 1414,
    "name": "Boisterous Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25278": 2000
    }
  },
  {
    "dungeonID": 1415,
    "name": "Crystal Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25279": 2000
    }
  },
  {
    "dungeonID": 1416,
    "name": "Swarm Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25273": 2000
    }
  },
  {
    "dungeonID": 1417,
    "name": "Fluttering Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25268": 500
    }
  },
  {
    "dungeonID": 1418,
    "name": "Small Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25277": 2000
    }
  },
  {
    "dungeonID": 1419,
    "name": "Goose Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25274": 2000
    }
  },
  {
    "dungeonID": 1420,
    "name": "Flowing Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25275": 2000
    }
  },
  {
    "dungeonID": 1421,
    "name": "Cobra Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25276": 500
    }
  },
  {
    "dungeonID": 1427,
    "name": "Cardinal Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25278": 6000
    }
  },
  {
    "dungeonID": 1440,
    "name": "Shiny Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25273": 6000
    }
  },
  {
    "dungeonID": 1441,
    "name": "Whirling Nebula",
    "valueBand": "lowsec",
    "quantities": {
      "25276": 6000
    }
  },
  {
    "dungeonID": 1442,
    "name": "Diamond Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25275": 6000
    }
  },
  {
    "dungeonID": 1444,
    "name": "Glistening Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25279": 6000
    }
  },
  {
    "dungeonID": 1445,
    "name": "Rimy Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25277": 6000
    }
  },
  {
    "dungeonID": 1446,
    "name": "Icy Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25274": 6000
    }
  },
  {
    "dungeonID": 1447,
    "name": "Dewy Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25268": 6000
    }
  },
  {
    "dungeonID": 1569,
    "name": "Foggy Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25268": 6000
    }
  },
  {
    "dungeonID": 2527,
    "name": "Flame Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28700": 2000
    }
  },
  {
    "dungeonID": 2528,
    "name": "Ghost Nebula",
    "valueBand": "highsec",
    "quantities": {
      "28695": 2000
    }
  },
  {
    "dungeonID": 2529,
    "name": "Sunspark Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28694": 2000
    }
  },
  {
    "dungeonID": 2530,
    "name": "Smoking Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28697": 2000
    }
  },
  {
    "dungeonID": 2531,
    "name": "Sister Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28698": 2000
    }
  },
  {
    "dungeonID": 2532,
    "name": "Wild Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28699": 2000
    }
  },
  {
    "dungeonID": 2533,
    "name": "Bright Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28701": 2000
    }
  },
  {
    "dungeonID": 2534,
    "name": "Calabash Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28696": 2000
    }
  },
  {
    "dungeonID": 2535,
    "name": "Pipe Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28700": 6000
    }
  },
  {
    "dungeonID": 2536,
    "name": "Eagle Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28695": 6000
    }
  },
  {
    "dungeonID": 2537,
    "name": "Diablo Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28694": 6000
    }
  },
  {
    "dungeonID": 2538,
    "name": "Ring Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28697": 6000
    }
  },
  {
    "dungeonID": 2539,
    "name": "Helix Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28698": 6000
    }
  },
  {
    "dungeonID": 2540,
    "name": "Blackeye Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28699": 6000
    }
  },
  {
    "dungeonID": 2541,
    "name": "Sparking Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28701": 6000
    }
  },
  {
    "dungeonID": 2542,
    "name": "Glass Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "28696": 6000
    }
  },
  {
    "dungeonID": 3394,
    "name": "Bandit Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25268": 1000
    }
  },
  {
    "dungeonID": 3395,
    "name": "Rapture Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25279": 2000
    }
  },
  {
    "dungeonID": 3396,
    "name": "Profiteer Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25273": 1000
    }
  },
  {
    "dungeonID": 3397,
    "name": "Forgotten Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25274": 1000
    }
  },
  {
    "dungeonID": 3398,
    "name": "Phoenix Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25275": 1000
    }
  },
  {
    "dungeonID": 3399,
    "name": "Saintly Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25278": 2000
    }
  },
  {
    "dungeonID": 3403,
    "name": "Emerald Nebula",
    "valueBand": "highsec",
    "quantities": {
      "25277": 2000
    }
  },
  {
    "dungeonID": 3404,
    "name": "Crimson Nebula",
    "valueBand": "nullsec",
    "quantities": {
      "25276": 2000
    }
  },
  {
    "dungeonID": 3555,
    "name": "Barren Perimeter Reservoir",
    "valueBand": "highsec",
    "quantities": {
      "30370": 12000,
      "30371": 6000
    }
  },
  {
    "dungeonID": 3556,
    "name": "Token Perimeter Reservoir",
    "valueBand": "highsec",
    "quantities": {
      "30371": 12000,
      "30372": 6000
    }
  },
  {
    "dungeonID": 3557,
    "name": "Minor Perimeter Reservoir",
    "valueBand": "highsec",
    "quantities": {
      "30372": 12000,
      "30373": 6000
    }
  },
  {
    "dungeonID": 3558,
    "name": "Ordinary Perimeter Reservoir",
    "valueBand": "highsec",
    "quantities": {
      "30373": 12000,
      "30374": 6000
    }
  },
  {
    "dungeonID": 3559,
    "name": "Sizeable Perimeter Reservoir",
    "valueBand": "highsec",
    "quantities": {
      "30370": 6000,
      "30374": 12000
    }
  },
  {
    "dungeonID": 3560,
    "name": "Bountiful Frontier Reservoir",
    "valueBand": "nullsec",
    "quantities": {
      "30375": 20000,
      "30376": 4000
    }
  },
  {
    "dungeonID": 3561,
    "name": "Vast Frontier Reservoir",
    "valueBand": "nullsec",
    "quantities": {
      "30375": 4000,
      "30376": 20000
    }
  },
  {
    "dungeonID": 3562,
    "name": "Instrumental Core Reservoir",
    "valueBand": "lowsec",
    "quantities": {
      "30377": 24000,
      "30378": 2000
    }
  },
  {
    "dungeonID": 3563,
    "name": "Vital Core Reservoir",
    "valueBand": "lowsec",
    "quantities": {
      "30377": 2000,
      "30378": 24000
    }
  }
];
const BY_TEMPLATE = new Map(SITE_ROWS.map(row => ["client-dungeon:" + row.dungeonID, row]));
const BY_TYPE = new Map(GAS_ITEMS.map(row => [row.typeID, row]));
// LU's own copy of a site (knownSpaceGasSites.js) names the same row.
const LU_SITE_PREFIX = "living-universe:known-gas:";
const siteRow = templateID => BY_TEMPLATE.get(String(templateID || "").replace(LU_SITE_PREFIX, "client-dungeon:")) || null;
// An ended LU site is followed by the next one a day later.
function respawnAt(instance) {
  const timers = instance.timers || {};
  return (Number(timers.completedAtMs || timers.failedAtMs || timers.despawnAtMs || timers.expiresAtMs ||
    timers.lastUpdatedAtMs || timers.createdAtMs) || 0) + 86_400_000;
}
function risk(template) {
  const hints = template?.populationHints || {};
  return hints.safeFromNpc === true
    ? "No authored NPC defenders. Other players can still attack."
    : "Defenders may attack on arrival. No safe harvesting window is promised.";
}

// What the gas of one site is worth at the frozen prices; null for a site outside the list.
function finiteValue(templateID) {
  const row = siteRow(templateID);
  return row ? Object.entries(row.quantities).reduce((sum, [typeID, quantity]) =>
    sum + quantity * BY_TYPE.get(Number(typeID)).averagePrice, 0) : null;
}

function isAmbientGas(instance) {
  if (instance?.runtimeFlags?.luOwnedSite === true) return instance.siteFamily === "gas"; // knownSpaceGasSites.js
  const family = instance?.metadata?.spawnFamilyKey || instance?.spawnState?.spawnFamilyKey || "gas";
  return ["gas", "gas_nebula", "wormhole_gas"].includes(family) &&
    instance?.siteFamily === "gas" && instance.runtimeFlags?.generatedMining !== true &&
    instance.siteOrigin !== "generatedMining" && instance.runtimeFlags?.universeSeeded === true &&
    // An old 1.0.2 site off stock's clock (knownSpaceGasSites.js) is still one.
    (instance.runtimeFlags?.universePersistent === true || instance.metadata?.gasPolicyVersion != null) &&
    instance.runtimeFlags?.missionRuntime !== true;
}

module.exports = { PRICE_SNAPSHOT, GAS_ITEMS, SITE_ROWS, BY_TEMPLATE, BY_TYPE, LU_SITE_PREFIX, siteRow, respawnAt, risk, finiteValue, isAmbientGas };
