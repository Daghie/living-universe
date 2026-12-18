"use strict";

// Solo hauler and miner flights. Pure helpers; the planner and runtime call
// them, so a population can be checked without a world.
//
// A faction's hauler or miner pilots are normally cut into the largest wings
// their role allows (3 haulers, 4 miners), and a solo is only what is left over.
// With a solo percentage, that share of the pilots flies alone instead.

// One mixed draw in [0, 1) per decision: FNV-1a over the parts, then Murmur3's finalizer. This is the
// scheme of the engine's livingDeterminism (stableHash32 + seededStream), repeated here because a
// _secondary file may not import the engine, and because plain FNV-1a over seeds that differ only in a
// trailing counter ("...:solo:3", "...:solo:4") is correlated, which is exactly what these seeds are.
function unit(...parts) {
  const text = parts.map(part => String(part)).join("|");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  let mixed = hash >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35) >>> 0;
  return ((mixed ^ (mixed >>> 16)) >>> 0) / 0x100000000;
}
const deterministicUnit = unit;

// How many of `count` pilots fly solo, and how many whole wings the rest make.
// At 0% this equals the greedy split the planner has always used
// (solos = count % wingSize), so a world without the setting is unchanged.
function splitPacks(count, wingSize, percent = 0) {
  const total = Math.max(0, Math.trunc(Number(count) || 0));
  const size = Math.max(1, Math.trunc(Number(wingSize) || 1));
  const share = Math.min(100, Math.max(0, Number(percent) || 0));
  let solos = Math.round((total * share) / 100);
  solos += (total - solos) % size;
  const wings = (total - solos) / size;
  return { wings, solos };
}

// Size of pack `index` (0-based) out of wings + solos packs, with the solos
// spread evenly through the order rather than piled at the end. Pack index
// picks a hull band or skill tier, so a solo block at the end would take only
// the top rungs.
function packSizeAt(index, wings, solos, wingSize) {
  const packs = wings + solos;
  if (solos <= 0) return wingSize;
  if (wings <= 0) return 1;
  // Solo packs sit at the even slots of a Bresenham walk across the packs.
  const before = Math.floor((index * solos) / packs);
  const through = Math.floor(((index + 1) * solos) / packs);
  return through > before ? 1 : wingSize;
}

// Hull odds for a solo miner (highsec ore line, plus the ice step later):
// entry Venture, a few Retrievers, a very few Hulks. The experienced tier is
// the small-hold yield barge, a fleet ship, so it is skipped.
const SOLO_MINER_TIERS = Object.freeze([
  Object.freeze({ upTo: 0.94, tier: "entry" }),
  Object.freeze({ upTo: 0.98, tier: "competent" }),
  Object.freeze({ upTo: 1, tier: "specialist" }),
]);

function soloMinerTier(seed) {
  const roll = deterministicUnit("solo-miner-tier", seed);
  return SOLO_MINER_TIERS.find(row => roll < row.upTo).tier;
}

// Band odds for a solo hauler: fast T1, bulk T1, T2 transport, freighter.
const SOLO_HAULER_BANDS = Object.freeze([
  Object.freeze({ upTo: 0.55, group: "haulerCivilian" }),
  Object.freeze({ upTo: 0.88, group: "haulerStandard" }),
  Object.freeze({ upTo: 0.93, group: "haulerBulk" }),
  Object.freeze({ upTo: 0.99, group: "haulerSecure" }),
  Object.freeze({ upTo: 1, group: "haulerTrunk" }),
]);

function soloHaulerBand(seed) {
  const roll = deterministicUnit("solo-hauler-band", seed);
  return SOLO_HAULER_BANDS.find(row => roll < row.upTo).group;
}

// The bands whose hull is a T1 hauler.
const T1_HAULER_BANDS = Object.freeze(new Set(["haulerCivilian", "haulerStandard", "haulerBulk"]));

// Share of warps that land 10 km off, by hull class (user rule): T1 haulers
// 75%, every other transport 5%.
const LANDING_10KM_SHARE = Object.freeze({ t1: 0.75, other: 0.05 });
const SOLO_LANDING_OFF_METERS = 10_000;

function soloHaulerLandingMeters(groupKey, seed) {
  const share = T1_HAULER_BANDS.has(groupKey) ? LANDING_10KM_SHARE.t1 : LANDING_10KM_SHARE.other;
  return deterministicUnit("solo-hauler-landing", seed) < share ? SOLO_LANDING_OFF_METERS : 0;
}

// A noob miner crew: every pilot is an entry-tier miner (a solo Venture, or an all-Venture wing).
// A wing with a mining-support ship is not: its Orca or Porpoise gives the leave call.
function isNoobMinerCrew(actors) {
  return Array.isArray(actors) && actors.length > 0 &&
    actors.every(actor => actor && actor.role === "miner" && actor.skillTier === "entry");
}

module.exports = {
  isNoobMinerCrew,
  splitPacks,
  packSizeAt,
  soloMinerTier,
  soloHaulerBand,
  soloHaulerLandingMeters,
  SOLO_MINER_TIERS,
  SOLO_HAULER_BANDS,
  T1_HAULER_BANDS,
  SOLO_LANDING_OFF_METERS,
};
