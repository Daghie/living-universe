"use strict";

// The number at the end of a living actor ID (`living_actor_0417` -> 417,
// `living_actor_10417` -> 10417). Actor IDs are padded to at least four digits,
// not exactly four, so `actorID.slice(-4)` reads pilot 10,417 as pilot 417 once a
// population passes 9,999. Plan pilots are numbered 1..target and the lore extras
// (wing logistics, pirate scouts) after them, so "added" is `actorNumber > target`.
module.exports = function actorNumber(actorID) {
  const digits = /(\d+)$/.exec(String(actorID || ""));
  if (!digits) throw new Error(`Not a numbered actor ID: ${actorID}`);
  return Number(digits[1]);
};
