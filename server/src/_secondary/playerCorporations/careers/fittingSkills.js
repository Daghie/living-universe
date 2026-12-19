"use strict";

// The skills that move a fit's CPU, power grid or calibration beyond what the
// fit's own required skills and the common pilot skills of doctrine authoring
// cover. One list, used by the fully-trained check (corpLadders) and by fix
// advice (fitAdvice), so "all fitting skills at V" means the same in both.
//
// Rigging skills are on it because rigs carry drawbacks (a drone rig lowers
// the ship's CPU output) and the matching Rigging skill cuts them 10% per
// level, yet no rig lists its Rigging skill as required.

const BASE_FITTING_SKILLS = Object.freeze([
  "Power Grid Management",
  "CPU Management",
  "Weapon Upgrades",
  "Advanced Weapon Upgrades",
  "Shield Upgrades",
  "Energy Grid Upgrades",
  "Electronics Upgrades",
]);

const RIGGING_SKILLS = Object.freeze([
  "Drones Rigging",
  "Launcher Rigging",
  "Energy Weapon Rigging",
  "Hybrid Weapon Rigging",
  "Projectile Weapon Rigging",
  "Electronic Superiority Rigging",
  "Armor Rigging",
  "Shield Rigging",
  "Astronautics Rigging",
]);

const FITTING_SKILLS = Object.freeze([...BASE_FITTING_SKILLS, ...RIGGING_SKILLS]);

// The names the fully-trained check adds to doctrine authoring's common list: the
// ones it does not already carry, which is every rigging skill and Electronics
// Upgrades. Naming one that is already common is harmless (the higher level wins).
const FULLY_TRAINED_EXTRA = Object.freeze(Object.fromEntries(
  [...RIGGING_SKILLS, "Electronics Upgrades"].map((name) => [name, 5]),
));

module.exports = { BASE_FITTING_SKILLS, RIGGING_SKILLS, FITTING_SKILLS, FULLY_TRAINED_EXTRA };
