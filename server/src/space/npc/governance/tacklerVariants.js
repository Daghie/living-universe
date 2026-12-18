"use strict";

// The wing tackler's own fit, derived from the rung its wing flies.
//
// Owner decisions, 28 Oct 2026 (fights-tackle): one tackler per guard, escort
// and raider wing; its fit carries a warp scrambler and a stasis webifier; an
// existing Warp Disruptor is SWAPPED for a Warp Scrambler I on the tackler only,
// and every other ship of the wing keeps its fit. A ladder wing is three or four
// copies of one package rung, so "the tackler only" needs a fit of its own: this
// file derives it from the rung's authority record, and the population pass
// points one pilot per wing at it.
//
// The transform, in the order the owner set it:
//   1. the first Warp Disruptor becomes a Warp Scrambler I, in the same slot;
//      a fit with no point gains a scram in a free mid;
//   2. a fit with no web gains a Stasis Webifier I in a free mid;
//   3. with no free mid, a non-defensive utility mid gives way (sensor booster,
//      target painter, tracking computer, dampener, ECM, a spare disruptor);
//   4. still illegal (CPU/PG), the web gives way. Never the prop mod, the scram
//      or the tank. A rung that cannot carry a scram at all gets no variant.
//
// Derived from the record after our package overrides, and built through the
// same buildDoctrine as the rung, so validation, slots and pilot skills are the
// rung's own. Never adopted from real fits: package doctrines are not.

const FIRST_MID_FLAG = 19;
const LAST_MID_FLAG = 26;
const TACKLER_SUFFIX = "-tackler";
const SCRAMBLER_NAME = "Warp Scrambler I";
const WEBIFIER_NAME = "Stasis Webifier I";

// The ladder rungs whose wings get a tackler: police anti-pirate response and
// pirate roamers, the two ladders police, defence, escort and raider wings fly.
const TACKLER_RUNG_PATTERN =
  /^(police-[a-z]+-anti-pirate-response|pirate-[a-z]+-roamer)-(entry|competent|experienced|specialist)$/;

const GIVE_WAY_PATTERN =
  /Sensor Booster|Target Painter|Tracking Computer|Remote Sensor Dampener|ECM|Warp Disruptor/i;

const isMid = (entry) => {
  const flagID = Math.trunc(Number(entry && entry.flagID) || 0);
  return flagID >= FIRST_MID_FLAG && flagID <= LAST_MID_FLAG;
};
const nameOf = (entry) => String(entry && entry.name || "");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function freeMidFlag(modules, midSlots) {
  const used = new Set(modules.filter(isMid).map((entry) => Math.trunc(Number(entry.flagID))));
  const last = Math.min(LAST_MID_FLAG, FIRST_MID_FLAG + Math.max(0, midSlots) - 1);
  for (let flagID = FIRST_MID_FLAG; flagID <= last; flagID += 1) {
    if (!used.has(flagID)) return flagID;
  }
  return 0;
}

function isTacklerRung(record) {
  return TACKLER_RUNG_PATTERN.test(String(record && record.id || ""));
}

function tacklerPackageID(packageID) {
  return `${String(packageID || "").trim()}${TACKLER_SUFFIX}`;
}

/**
 * The candidate records for one rung, best first: with the web, then without.
 * `typeIDByName` and `midSlots` are injected so the transform has no reference
 * data of its own. Returns [] when the fit cannot carry a scram at all.
 */
function tacklerVariantRecords(record, { typeIDByName, midSlots }) {
  if (!isTacklerRung(record)) return [];
  const scram = { name: SCRAMBLER_NAME, typeID: typeIDByName(SCRAMBLER_NAME) };
  const web = { name: WEBIFIER_NAME, typeID: typeIDByName(WEBIFIER_NAME) };
  const modules = clone(Array.isArray(record.modules) ? record.modules : []);

  // 1. the point: swap the first disruptor (a spare stays, and may give way), or add a scram.
  let scrams = 0;
  for (const entry of modules) {
    if (/Warp Disruptor/i.test(nameOf(entry)) && scrams === 0) {
      Object.assign(entry, scram);
      scrams += 1;
    } else if (/Warp Scrambler/i.test(nameOf(entry))) {
      scrams += 1;
    }
  }
  const giveWay = () => modules.findIndex((entry) => isMid(entry) && GIVE_WAY_PATTERN.test(nameOf(entry)));
  const place = (module) => {
    let flagID = freeMidFlag(modules, midSlots);
    if (!flagID) {
      const index = giveWay();
      if (index < 0) return false;
      flagID = Math.trunc(Number(modules[index].flagID));
      modules.splice(index, 1);
    }
    modules.push({ ...module, flagID });
    return true;
  };
  if (scrams === 0 && !place(scram)) return [];

  const variant = (withModules) => ({
    ...clone(record),
    id: tacklerPackageID(record.id),
    modules: withModules,
  });
  const withoutWeb = clone(modules);
  if (modules.some((entry) => /Stasis Webifier/i.test(nameOf(entry)))) {
    return [variant(modules)];
  }
  return place(web) ? [variant(modules), variant(withoutWeb)] : [variant(withoutWeb)];
}

module.exports = {
  TACKLER_SUFFIX,
  SCRAMBLER_NAME,
  WEBIFIER_NAME,
  isTacklerRung,
  tacklerPackageID,
  tacklerVariantRecords,
};
