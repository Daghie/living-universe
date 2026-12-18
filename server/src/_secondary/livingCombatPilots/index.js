"use strict";

// modApi.livingCombatPilots: the LU combat brain's public seams. `calls` is the shared instance
// LU Industry Pilot Logic reports victims to and subscribes to (onAttack).
const { calls, createCalls } = require("./calls");

module.exports = { calls, createCalls };
