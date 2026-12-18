"use strict";

// Mining wings. Four ships working a belt or ice field on a duty route, which
// is the only family routed off the network graph.

module.exports = {
  key: "miner",
  planOrder: 20,
  emitOrder: 50,
  shipsPerFlight: 4,

  planShips(target, { quantiseShips }) {
    return quantiseShips(target, 0.24, 4);
  },

  // Ice and low-security ore are separate lines of work rather than rungs: a
  // Mackinaw is not a better Hulk, it cuts a different rock, and the low-sec
  // wing is picked for where it is willing to fly. They take their share off the
  // top and the ore ladder is dealt across everything left.
  //
  // They still sit on a rung for a reader: the low-security wing is skiffs under
  // a Porpoise and the ice wing is Mackinaws under an Orca, which is barge and
  // exhumer work however different the rock is.
  reservedBands: [
    { upTo: 7, group: "minerLowsec", rung: 3 },
    { upTo: 13, group: "minerIce", rung: 4 },
  ],

  // The ore ladder. A wing climbs as one -- four Ventures, four barges, four
  // exhumers, then exhumers with an Orca running foreman bursts over them.
  tiers: {
    entry: "minerStandard",
    competent: "minerBarge",
    experienced: "minerExhumer",
    specialist: "minerElite",
  },

  // The wing's own governance says what it mines and where it is willing to
  // work; the duty routes are filtered to match.
  routePool({ governanceRows, dutySpecs }) {
    const miningProfile = governanceRows.find((row) => row.miningProfile) || {};
    const resourceFamily = String(
      miningProfile.miningProfile && miningProfile.miningProfile.resourceFamily || "ore",
    );
    const lowSecurityOperation = String(
      miningProfile.miningProfile && miningProfile.miningProfile.operatingBand || "",
    ) === "lowsec";
    return dutySpecs.all.filter((route) => (
      String(route.resourceFamily || "ore") === resourceFamily &&
      (lowSecurityOperation ? route.riskBand !== "highsec" : route.riskBand === "highsec")
    ));
  },

  assignment: "mining",

  // A mining wing fights where it works — at the belt, not at a gate.
  dutyAnchored: true,
};
