"use strict";

// the gate camp at the far end of a Blockade Run. Who is in it, by agent level and the
// destination system's pirate. courierEncounters.js springs it.
//
//   level 3   3 frigates (one scrambles), 1 destroyer; two more frigates answer a minute into the fight.
//             Kill the scrambler and leave, or burn back to the gate.
//   level 4   4 frigates (two scramble), 1 cruiser; half the time one scrambler webs too.
//   level 5   5 frigates (two scramble), 1 cruiser, 1 battlecruiser.
//
// The scrambling frigates are web-and-scramble hulls with the web switched off (noWeb), so nothing else slows a
// ship down. 75 % of runs have a camp; it is rolled once per mission, so leaving and coming back does not clear it.

const CAMP_CHANCE_PERCENT = 75;
const WEB_CHANCE_PERCENT = 50; // level 4: one of the scramblers keeps its web
const FALLBACK_PIRATE = "angels";

const HULLS = Object.freeze({
  angels: { scrambler: "parity_arch_angel_hijacker", frigate: "parity_gistii_raider",
    destroyer: "parity_gistior_seizer", cruiser: "parity_gistum_marauder", battlecruiser: "parity_gistatis_praefectus" },
  blood: { scrambler: "parity_elder_blood_worshipper", frigate: "parity_corpii_diviner",
    destroyer: "parity_corpior_friar", cruiser: "parity_corpum_arch_sage", battlecruiser: "parity_corpatis_shade" },
  guristas: { scrambler: "parity_dire_pithi_arrogator", frigate: "parity_pithi_plunderer",
    destroyer: "parity_pithior_terrorist", cruiser: "parity_pithum_mortifier",
    battlecruiser: "parity_pithatis_assaulter" },
  sanshas: { scrambler: "parity_centii_loyal_minion", frigate: "parity_centii_plague",
    destroyer: "parity_centior_monster", cruiser: "parity_centum_mutilator", battlecruiser: "parity_centatis_devil" },
  serpentis: { scrambler: "parity_coreli_guardian_initiate", frigate: "parity_coreli_safeguard",
    destroyer: "parity_corelior_cannoneer", cruiser: "parity_corelum_chief_defender",
    battlecruiser: "parity_corelatis_platoon_leader" },
});

// -> { ships: [{ profileID, noWeb, large }], backup: [same] }
function campFor(pirateKey, level, webRoll = 0) {
  const hulls = HULLS[pirateKey] || HULLS[FALLBACK_PIRATE];
  const small = (role, noWeb = false) => ({ profileID: hulls[role], noWeb, large: false });
  const big = (role) => ({ profileID: hulls[role], noWeb: false, large: true });
  if (level >= 5) {
    return { ships: [small("scrambler", true), small("scrambler", true), small("frigate"), small("frigate"),
      small("frigate"), big("cruiser"), big("battlecruiser")], backup: [] };
  }
  if (level === 4) {
    return { ships: [small("scrambler", webRoll % 100 >= WEB_CHANCE_PERCENT), small("scrambler", true),
      small("frigate"), small("frigate"), big("cruiser")], backup: [] };
  }
  return { ships: [small("scrambler", true), small("frigate"), small("frigate"), big("destroyer")],
    backup: [small("frigate"), small("frigate")] };
}

module.exports = { CAMP_CHANCE_PERCENT, WEB_CHANCE_PERCENT, HULLS, campFor };
