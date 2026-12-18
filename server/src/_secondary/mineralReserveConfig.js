"use strict";
const engine = require("../modApi");

// The schema and runtime read the same limits. These are faction-wide SELL
// floors; neither local production nor internal freight has to retain them.
const MINERALS = Object.freeze([
  [34, "Tritanium", 500_000_000], [35, "Pyerite", 500_000_000],
  [36, "Mexallon", 200_000_000], [37, "Isogen", 50_000_000],
  [38, "Nocxium", 12_000_000], [39, "Zydrine", 5_000_000],
  [40, "Megacyte", 5_000_000], [11399, "Morphite", 500_000],
].map(([typeID, name, floor]) => Object.freeze({ typeID, name, floor })));
const fields = [
  ...MINERALS.map(mineral => ({ name: "strategic" + mineral.name,
    key: "livingEconomyStrategic" + mineral.name, fallback: mineral.floor, min: 0, max: 10_000_000_000,
    description: `Refined ${mineral.name} retained across each faction's authorized bases before selling. Factories may spend it freely.` })),
  { name: "workingDays", key: "livingEconomyWorkingSupplyDays", fallback: 3, min: 1, max: 30,
    description: "Online days of measured factory input use retained at each base, plus its fleet-loss burst." },
  { name: "burstShips", key: "livingEconomyReserveBurstShips", fallback: 24, min: 12, max: 96,
    description: "Complete current pilot fits costed for each base's loss burst, including a mining wing and its escorts." },
  { name: "policySeconds", key: "livingEconomyReservePolicySeconds", fallback: 60, min: 60, max: 600,
    description: "Minimum interval between bounded mineral reserve policy captures. No stock is granted when targets change." },
  { name: "iceProductMinimum", key: "livingEconomyIceProductMinimum", fallback: 100, min: 1, max: 1000000,
    description: "Small faction-wide required stock of EACH refined ice product. Mining and refining must supply it; no materials are granted." },
];
const clamps = Object.freeze(Object.fromEntries(fields.map(({ name, key, fallback, min, max }) =>
  [name, Object.freeze({ key, fallback, min, max, integer: true })])));
const schema = fields.map(({ key, fallback, min, max, description }) => ({
  domain: "xeve", section: "livingEconomy", key, defaultValue: fallback,
  envVar: "EVEJS_" + key.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase(), envType: "number",
  minValue: min, maxValue: max, description, validValues: `Integer from ${min} through ${max}.`,
}));
function settings(config = {}) {
  const { applyClamp } = engine.livingModuleHost;
  return Object.fromEntries(Object.entries(clamps).map(([name, spec]) => [name, applyClamp(spec, config)]));
}
module.exports = { MINERALS, clamps, schema, settings };
