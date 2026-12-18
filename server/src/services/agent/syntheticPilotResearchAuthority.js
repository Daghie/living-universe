"use strict";

// How this service learns that some characters are not players.
//
// Stock EveJS has no such characters, so nothing registers here and every
// character classifies as a player -- the service behaves exactly as it did
// before this seam existed. Living Universe projects synthetic pilots into the
// world, and registers the two halves it owns:
//
//   * the pilot directory registers the predicate, because it is the record
//     authority for what a synthetic pilot is;
//   * the manufacturer research identity bridge registers the command tickets,
//     because it is what issues them.
//
// The halves are deliberately separate, and that is what keeps the seam from
// failing open. The dangerous state would be a synthetic pilot that classifies
// as a player, because both this service and skillState use the answer to
// decide whether to *refuse* a write -- a silent yes is worse than a throw. It
// cannot happen here:
//
//   * A synthetic pilot cannot exist without the directory that holds it, so
//     whenever there is one to misclassify, the predicate is registered.
//   * A synthetic pilot whose ticket issuer never registered is refused, not
//     waved through: consumeResearchCommandAuthorizationDetails answers null
//     with no command authority, and a refused ticket is a refused command.
//
// classifyPilot therefore reports three states rather than a boolean, so
// "nobody can answer" stays distinguishable from "answered, and it is a
// player". Collapsing those two is the bug this shape exists to prevent.
//
// Where the pilot half actually lives
// -----------------------------------
// Only the command tickets below are research-specific. The pilot-identity
// half turned out to be shared with characterState, skillState, charMgrService
// and configService, so it moved to services/_shared/syntheticPilotAuthority:
// four stock services reading a module under services/agent/ would have been a
// second inversion rather than a fix. This module forwards to it rather than
// keeping a second copy of the state, so there is still exactly one
// registration and one answer however it is asked for, and callers already
// pointed here -- researchRuntime, and the bridge -- keep working unchanged.

const path = require("node:path");

const sharedPilotAuthority = require(path.join(
  __dirname,
  "../_shared/syntheticPilotAuthority",
));

// The command vocabulary the seam speaks. It lives on this side because it is
// the contract, not the mod's private detail; the bridge imports it from here
// and re-exports it for its own callers.
const RESEARCH_COMMANDS = Object.freeze({
  START_RESEARCH: "research.start",
  CANCEL_RESEARCH: "research.cancel",
  BUY_DATACORES: "research.buy_datacores",
});

// Re-exported rather than redeclared, so a caller comparing an answer from
// here against a constant from there cannot find them drifted apart.
const { PILOT_UNKNOWN, PILOT_PLAYER, PILOT_SYNTHETIC } = sharedPilotAuthority;

let commandAuthority = null;

function registerPilotDirectory(directory) {
  return sharedPilotAuthority.registerPilotDirectory(directory);
}

function registerCommandAuthority(authority) {
  if (
    !authority ||
    typeof authority.consumeResearchCommandAuthorizationDetails !== "function"
  ) {
    return {
      success: false,
      errorMsg: "SYNTHETIC_RESEARCH_COMMAND_AUTHORITY_INVALID",
    };
  }
  commandAuthority = authority;
  return { success: true };
}

// Both halves exist for tests that need the unregistered state back; nothing in
// the running server unregisters, because nothing unloads the mod.
function unregisterPilotDirectory() {
  sharedPilotAuthority.unregisterPilotDirectory();
}

function unregisterCommandAuthority() {
  commandAuthority = null;
}

// What a test or a bootstrap check asks to prove the seam is wired, rather than
// inferring it from an answer that looks the same either way. Both halves are
// reported from here even though only one of them lives here, because "is the
// research seam wired" is a question about both.
function describeRegistration() {
  return {
    pilotDirectory:
      sharedPilotAuthority.describeRegistration().pilotDirectory,
    commandAuthority: commandAuthority !== null,
  };
}

function classifyPilot(characterID) {
  return sharedPilotAuthority.classifyPilot(characterID);
}

function isSyntheticPilot(characterID) {
  return sharedPilotAuthority.isSyntheticPilot(characterID);
}

// Null means the ticket was not honoured, and an unregistered authority is one
// of the ways that happens: a ticket nobody can check is a ticket that fails.
function consumeResearchCommandAuthorizationDetails(authorization, expected = {}) {
  if (!commandAuthority) {
    return null;
  }
  return commandAuthority.consumeResearchCommandAuthorizationDetails(
    authorization,
    expected,
  );
}

function consumeResearchCommandAuthorization(authorization, expected = {}) {
  return Boolean(
    consumeResearchCommandAuthorizationDetails(authorization, expected),
  );
}

module.exports = {
  PILOT_PLAYER,
  PILOT_SYNTHETIC,
  PILOT_UNKNOWN,
  RESEARCH_COMMANDS,
  classifyPilot,
  consumeResearchCommandAuthorization,
  consumeResearchCommandAuthorizationDetails,
  describeRegistration,
  isSyntheticPilot,
  registerCommandAuthority,
  registerPilotDirectory,
  unregisterCommandAuthority,
  unregisterPilotDirectory,
};
