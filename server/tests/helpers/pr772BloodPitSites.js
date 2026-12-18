"use strict";
// Pull request 772, Blood Pit screen group (16 Dec 2026). tools/lu-mission-builder/combatDesigns.js, design "bloodPit", wave "Pit Fighters":
// roles line,line,line -> screen,screen,line,line,line. WHY: T15 (luMissionBuilderRosters) wants every level 4 site to hold a battleship AND a
// frigate AND a cruiser screen; the Blood Pit design had no screen role, so 8 of its 12 level 4 sites held battleships only (red on 851c7425a).
// A screen at level 2-5 is a frigate (L2-L3) or alternately a frigate and a cruiser (L4); level 1 is unchanged.
// OWNER (via coord C1j, 16 Dec 12:56): "#772 Blood Pit = (1) add a small frigate/cruiser screen group ... re-pin with owner quote".
// combat.json and combat-global.json were rebuilt with the builder; exactly these 32 combat sites (level 2-5, 8 each) changed, no mission row changed,
// the 271 owner-(b) sites (pr772RebuiltSites.js) did not change. Winnable: each changed site stays at 0.946-1.101 of its level's stock hit points
// (builder band 0.70-1.30) and its summed dps moves 0.84-1.18x of before; +56 ships over the 32 sites, +2 groups, +1 wave.
const OWNER_QUOTE = "#772 Blood Pit = (1) add a small frigate/cruiser screen group";
const BLOODPIT_SCREEN_SITES = Object.freeze([
  "bloodPit:angels:2:destroy",
  "bloodPit:angels:2:recover",
  "bloodPit:angels:3:destroy",
  "bloodPit:angels:3:recover",
  "bloodPit:angels:4:destroy",
  "bloodPit:angels:4:recover",
  "bloodPit:angels:5:destroy",
  "bloodPit:angels:5:recover",
  "bloodPit:blood:2:clear",
  "bloodPit:blood:2:destroy",
  "bloodPit:blood:3:clear",
  "bloodPit:blood:3:destroy",
  "bloodPit:blood:4:clear",
  "bloodPit:blood:4:destroy",
  "bloodPit:blood:5:clear",
  "bloodPit:blood:5:destroy",
  "bloodPit:sanshas:2:clear",
  "bloodPit:sanshas:2:recover",
  "bloodPit:sanshas:3:clear",
  "bloodPit:sanshas:3:recover",
  "bloodPit:sanshas:4:clear",
  "bloodPit:sanshas:4:recover",
  "bloodPit:sanshas:5:clear",
  "bloodPit:sanshas:5:recover",
  "bloodPit:serpentis:2:destroy",
  "bloodPit:serpentis:2:recover",
  "bloodPit:serpentis:3:destroy",
  "bloodPit:serpentis:3:recover",
  "bloodPit:serpentis:4:destroy",
  "bloodPit:serpentis:4:recover",
  "bloodPit:serpentis:5:destroy",
  "bloodPit:serpentis:5:recover",
]);
module.exports = { OWNER_QUOTE, BLOODPIT_SCREEN_SITES, BLOODPIT_SCREEN_SITE_COUNT: 32 };
