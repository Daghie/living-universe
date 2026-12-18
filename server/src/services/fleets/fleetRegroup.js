"use strict";

// Fleet Regroup: a fleet, wing or squad commander calls the members under
// them to their ship.
//
// What the client does (fleetSvc.Regroup, eveCommands.CmdFleetGroup and the
// Regroup entries in the fleet window and fleet menus): only a member whose
// fleet role is fleet, wing or squad commander is offered the command; it
// calls the remote park's CmdFleetRegroup() with no arguments and shows its
// own local "Regrouping" notice. The client keeps no regroup state of its own. Every
// member also has the acceptsFleetRegroups preference ("Accept Fleet
// Regroups" in the fleet window), which the fleet already stores.
//
// What the server does is not in the client. The retail description is that
// Regroup "makes all members the commander has control over move towards
// him at full speed", and a member who turned off Accept Fleet Regroups is
// left out. So each such member who is in space in the commander's scene is
// given the client's own Approach order on the commander's ship (a follow at
// const.approachRange, 50 m) at full speed, through the normal follow
// command. That command's own rules decide who can move: a member in warp,
// docking, movement-locked, or on another grid is not moved, and nor is
// anyone when the commander is cloaked.

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
const {
  normalizeNumber,
} = require(path.join(__dirname, "../_shared/serviceHelpers"));
const spaceRuntime = require(path.join(__dirname, "../../space/runtime"));
const fleetRuntime = require(path.join(__dirname, "./fleetRuntime"));

// The client's const.approachRange: the range its Approach sends with
// CmdFollowBall.
const REGROUP_APPROACH_RANGE_METERS = 50;
const REGROUP_SPEED_FRACTION = 1.0;

// Returns how many members were set moving.
function regroupFleet(commanderSession) {
  const commanderCharID = normalizeNumber(
    commanderSession &&
      (commanderSession.characterID || commanderSession.charID),
    0,
  );
  const commanderSpace = commanderSession && commanderSession._space;
  const commanderShipID = normalizeNumber(
    commanderSpace && commanderSpace.shipID,
    0,
  );
  if (commanderCharID <= 0 || commanderShipID <= 0) {
    return 0;
  }

  // Command scope and the acceptsFleetRegroups preference; a member who is
  // not a commander has no one in scope.
  const followers = fleetRuntime.collectFleetRegroupFollowers(commanderCharID) || [];

  let movedCount = 0;
  for (const follower of followers) {
    const followerSession = follower && follower.session;
    const followerSpace = followerSession && followerSession._space;
    if (
      !followerSpace ||
      followerSpace.sceneKey !== commanderSpace.sceneKey
    ) {
      continue;
    }
    if (
      spaceRuntime.followBall(
        followerSession,
        commanderShipID,
        REGROUP_APPROACH_RANGE_METERS,
        { speedFraction: REGROUP_SPEED_FRACTION },
      )
    ) {
      movedCount += 1;
    }
  }

  log.info(
    `[FleetRegroup] commander char=${commanderCharID} ship=${commanderShipID} ` +
      `moved ${movedCount} of ${followers.length} member(s) in scope`,
  );
  return movedCount;
}

module.exports = {
  REGROUP_APPROACH_RANGE_METERS,
  regroupFleet,
};
