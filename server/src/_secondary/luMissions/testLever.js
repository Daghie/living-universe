"use strict";

// TEST ONLY: EVEJS_TEST_LU_MISSION_SHORTAGE="<agentID>:<typeID>:<quantity>", read through the one gate for
// test-only variables (_secondary/testOnlyEnv): honoured only in a source checkout, refused with one WARN in a
// player install, because it makes real treasury reservations for a made-up shortage. Read once per process.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const NAME = "EVEJS_TEST_LU_MISSION_SHORTAGE";

// '<agentID>:<typeID>:<quantity>', three positive whole numbers -> { agentID, typeID, quantity }, else undefined.
function parseShortage(raw) {
  const parts = String(raw || "").trim().split(":").map((part) => Number(part));
  if (parts.length !== 3 || !parts.every((part) => Number.isSafeInteger(part) && part > 0)) return undefined;
  const [agentID, typeID, quantity] = parts;
  return { agentID, typeID, quantity };
}

function readLever(options = {}) {
  return readTestOnlyEnv(NAME, { parse: parseShortage, describe: "<agentID>:<typeID>:<quantity> (whole numbers)", ...options });
}

let cached;
function lever() {
  if (cached === undefined) cached = readLever();
  return cached;
}

module.exports = { NAME, parseShortage, readLever, lever, _resetForTest() { cached = undefined; } };
