"use strict";

const path = require("path");
const YAML = require("yaml");

const {
  normalizeNumber,
  normalizeText,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));

function toInteger(value, fallback = 0) {
  const numericValue = normalizeNumber(value, fallback);
  return Number.isFinite(numericValue) ? Math.trunc(numericValue) : fallback;
}

function normalizeWingInfo(rawWing = {}) {
  const squadNames = Array.isArray(rawWing.squadNames)
    ? rawWing.squadNames
    : [];
  return {
    wingName: normalizeText(rawWing.wingName, "").slice(0, 10),
    wingIdx: toInteger(rawWing.wingIdx, 0),
    squadNames: squadNames.map((name) => normalizeText(name, "").slice(0, 10)),
  };
}

function normalizeFleetSetup(rawSetup) {
  if (!rawSetup || typeof rawSetup !== "object" || Array.isArray(rawSetup)) return null;
  const setupName = normalizeText(rawSetup.setupName, "").trim();
  if (!setupName) {
    return null;
  }

  const rawWingsInfo = rawSetup.wingsInfo && typeof rawSetup.wingsInfo === "object"
    ? Object.values(rawSetup.wingsInfo)
    : [];
  const wings = rawWingsInfo
    .filter((wing) => wing && typeof wing === "object" && !Array.isArray(wing))
    .map(normalizeWingInfo)
    .sort((left, right) => left.wingIdx - right.wingIdx);

  return {
    setupName,
    motd: Object.prototype.hasOwnProperty.call(rawSetup, "motd")
      ? normalizeText(rawSetup.motd, "")
      : undefined,
    isFreeMove: Object.prototype.hasOwnProperty.call(rawSetup, "isFreeMove")
      ? Boolean(rawSetup.isFreeMove)
      : undefined,
    maxFleetSize: Object.prototype.hasOwnProperty.call(rawSetup, "maxFleetSize")
      ? toInteger(rawSetup.maxFleetSize, 0)
      : undefined,
    defaultSquad: Array.isArray(rawSetup.defaultSquad)
      ? rawSetup.defaultSquad.slice(0, 3)
      : undefined,
    wings,
  };
}

function parseFleetSetupsSetting(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return new Map();
  }

  let saved = rawValue;
  if (typeof rawValue === "string") {
    try {
      // The retail client writes PyYAML safe_dump output, including inline sequences.
      saved = YAML.parse(rawValue, { version: "1.1" });
    } catch {
      return new Map();
    }
  }
  const parsedValue = Array.isArray(saved) ? saved
    : saved && typeof saved === "object" ? Object.values(saved) : [];

  const byName = new Map();
  for (const rawSetup of Array.isArray(parsedValue) ? parsedValue : []) {
    const setup = normalizeFleetSetup(rawSetup);
    if (!setup) {
      continue;
    }
    byName.set(setup.setupName, setup);
  }
  return byName;
}

function getFleetSetupByName(rawValue, setupName) {
  const normalizedName = normalizeText(setupName, "").trim();
  if (!normalizedName) {
    return null;
  }
  return parseFleetSetupsSetting(rawValue).get(normalizedName) || null;
}

module.exports = {
  parseFleetSetupsSetting,
  getFleetSetupByName,
};
