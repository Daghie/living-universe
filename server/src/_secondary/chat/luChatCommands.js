"use strict";

// LU's own slash commands, in front of stock's dispatcher (services/chat/chatCommands.js), which stays as
// stock ships it: it adds NAMES and HELP_LINES to its lists and asks run() first. run() answers null for
// every name that is not LU's. No name here may be one of stock's: "events" is stock's, LU has "event".
// The handlers are required at use: they pull in the Living Universe runtimes.

const commands = "../../services/chat/commands";
const reply = (...args) => require(`${commands}/commandReplies`).handledResult(...args);
const living = () => require(`${commands}/livingUniverse`);

function answer(result, session, chatHub, options) {
  if (result && typeof result.then === "function") {
    return result.then((settled) => answer(settled, session, chatHub, options));
  }
  return reply(chatHub, session, options, result.message, result.success === true);
}

function hireling(session, text, chatHub, options) {
  return answer(require("../../services/industrialHirelings/industrialHirelingCommand")
    .executeIndustrialHirelingCommand(session, text), session, chatHub, options);
}

const HANDLERS = {
  hireling,
  hirelings: hireling,
  corpmember: (session, text, chatHub, options) =>
    answer(require("../playerCorporations/corpSlash").executeCorpMemberSlash(session, text), session, chatHub, options),
  lucommand: (session, text, chatHub, options) =>
    answer(require("../luCommand/luCommandService").openForSession(session, text), session, chatHub, options),
  traffic: (...args) => living().handleAmbientTrafficCommand(...args),
  population: (...args) => living().handleLivingUniverseCommand(...args),
  economy: (...args) => living().handleLivingEconomyCommand(...args),
  tradewars: (...args) => living().handleTradeWarsCommand(...args),
  event: (...args) => living().handleLiveEventCommand(...args),
  gatejumpin: (...args) => require(`${commands}/npcCommands`).handleGateJumpInCommand(...args),
  // LU missions TEST lever (only while EVEJS_TEST_LU_MISSION_SHORTAGE is set): drive one LU mission
  // headless so a scripted login can prove an offer, hand-in and payment. Refuses otherwise.
  lumission: (session, text, chatHub, options) =>
    require("../luMissions/testCommand").run(session, text)
      .then((message) => reply(chatHub, session, options, message)),
};

const NAMES = Object.freeze(Object.keys(HANDLERS));

const HELP_LINES = Object.freeze([
  "/traffic [status|depart|reset]",
  "/population [status|depart|reset|conflicts|battle|rescue]",
  "/economy [status|jobs|stations|orders|industry|losses|salvage]",
  "/tradewars [status|stats] (trade wars between factions, and the combat-effect counters)",
  "/hireling [status|hire|order|destination|pause|resume|dismiss]",
  "/lucommand [corp] (opens the LU Command zoom view over the star map, or the Corp window)",
  "/corpmember add <miner|hauler|combat|logistics|explorer|industrialist> [rookie|veteran] | /corpmember role <characterID> <career> | /corpmember list | /corpmember pay|buy|lose|issue|return ... | /corpmember recruit [accept|reject|campaign|bonus|starter|division|pulse] ... | /corpmember treasury | /corpmember tax <percent> | /corpmember sim [money on|off|default|risk <x>|risk default] | /corpmember programs|buyback|srp|claim|fund ...",
  "/event [status|list|telemetry|definitions|spawn|advance|despawn] (GM/content/programmer)",
  "/lumission offer|accept|deliver|complete|status <agentID> (LU missions test lever only)",
  "/gatejumpin [amount] [profile]",
  "/solar <system name> anchor=<itemID> (lands at that object)",
]);

function run(command, session, argumentText, chatHub, options) {
  return Object.hasOwn(HANDLERS, command)
    ? HANDLERS[command](session, argumentText, chatHub, options)
    : null;
}

// The EVE client renders chat bodies as rich text: raw "<" and ">" are parsed as tags, and "\n" is not a
// line break. Escape angle brackets, swap the em dash for ASCII, join lines with <br> as the MOTD does.
function clientText(text) {
  return String(text)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/—/g, "-")
    .split("\n")
    .join("<br>");
}

module.exports = { NAMES, HELP_LINES, run, clientText };
