"use strict";

const { handledResult } = require("./commandReplies");
const { tokenizeQuotedArguments } = require("./commandArguments");
const { resolveCharacterTargetDescriptor, formatCharacterTargetLabel } = require("./characterTargets");
const { hasStaffDebugRole } = require("./commandAccess");

function executeFactionWarfareCommand(session, command, argumentText, chatHub, options) {
  const reply = message => handledResult(chatHub, session, options, message);
  if (!hasStaffDebugRole(session)) return reply("Faction warfare testing requires a staff/admin role.");
  const tokens = tokenizeQuotedArguments(argumentText);
  try {
    if (command === "fwvp") {
      if (tokens.length > 1 || (tokens.length === 1 && !/^\d+$/.test(tokens[0]))) return reply("Usage: /fwvp [points]");
      const authority = require("../../faction/factionWarfareAuthority");
      const systemID = Number(session.solarsystemid2 || session.solarsystemid);
      let system;
      if (tokens.length) {
        const { before, after } = authority.setTestVictoryPoints(systemID, Number(tokens[0]));
        system = after;
        require("../../faction/fwQueryPayloads").publishSystemChange(before, after);
      } else {
        system = authority.getSystem(systemID);
      }
      if (!system) return reply("You must be in a faction warfare system.");
      const status = system.transferAtMs ? `lost; takeover due ${new Date(system.transferAtMs).toISOString()}` : system.status;
      return reply(`FW system ${systemID}: faction ${system.occupierID}, ${system.score}/${system.threshold} VP (${status}).`);
    }
    if (command === "fwtimer") {
      if (tokens.length !== 1) return reply("Usage: /fwtimer <seconds>");
      const scene = require("../../../space/runtime").getSceneForSession(session);
      const id = require("../../faction/fwOpenRuntime").setRemainingTime(scene, session, Number(tokens[0]));
      return reply(`FW control point ${id}: ${Number(tokens[0])} seconds remaining for your militia. Normal capture conditions still apply.`);
    }
    const factionID = command === "fwenlist" ? Number(tokens.shift()) : null;
    if (command === "fwenlist" && !require("../../faction/factionWarfareAuthority").getMilitiaCorporationID(factionID))
      return reply("That faction does not support militia enlistment. Use 500001, 500002, 500003, 500004, 500010 or 500011.");
    if (tokens.length > 1) return reply(`Usage: /${command} ${command === "fwenlist" ? "<factionID> " : ""}[character]`);
    const target = resolveCharacterTargetDescriptor(session, tokens[0] || "me");
    if (!target.success || target.data.record.deletedAt || target.data.record.isDeleted) return reply("Character not found.");
    const { characterID, record } = target.data;
    const Service = require("../../corporation/fwCharacterEnlistmentMgrService");
    if (command === "fwenlist") {
      new Service().createDirectEnlistment([factionID], target.data.session || { characterID }, true);
      return reply(`Enlisted ${formatCharacterTargetLabel(target.data)} with faction ${factionID}.`);
    }
    if (command === "fwretire") {
      const label = formatCharacterTargetLabel(target.data);
      if (!record.directFactionID) return reply(`${label} has no direct enlistment to retire from.`);
      new Service().Handle_RemoveMyDirectEnlistment([], target.data.session || { characterID });
      return reply(`Retired ${label} from direct enlistment in faction ${record.directFactionID}.`);
    }
    const characters = require("../../character/characterState"), database = require("../../../gameStore");
    const result = characters.updateCharacterRecord(characterID, current => ({ ...current, directEnlistmentCooldownTimestamp: "0" }));
    if (!result.success) throw new Error("Could not clear the enlistment hold.");
    try {
      if (!database.flushTableSync("characters")?.success) throw new Error("Could not checkpoint the enlistment hold.");
    } catch (error) {
      characters.updateCharacterRecord(characterID, () => record);
      throw error;
    }
    target.data.session?.sendNotification?.("OnEnlistmentCooldownCleared", "charid", []);
    if(target.data.session) target.data.session.sendNotification?.("OnEnlistmentStateUpdated","charid",new Service().Handle_GetMyEnlistment([],target.data.session));
    if(require("../../faction/factionWarfareAuthority").isEnlistmentOnCooldown(characters.getCharacterRecord(characterID),require("../../_shared/serviceHelpers").currentFileTime()))
      return reply(`Cleared the direct hold for ${formatCharacterTargetLabel(target.data)}, but recent NPC militia employment still blocks normal enrollment for 24 hours from joining. Employment history was preserved. Staff can bypass it with /fwenlist followed by a faction ID and optional character name.`);
    return reply(`Cleared the direct-enlistment hold for ${formatCharacterTargetLabel(target.data)}. NPC employment cooldowns and other admission rules still apply.`);
  } catch (error) {
    const payload = error.machoErrorResponse?.payload?.header?.[1];
    const notify = payload?.[1]?.entries?.find(([key]) => key === "notify")?.[1];
    return reply(typeof notify === "string" ? notify : error.message);
  }
}

module.exports = { executeFactionWarfareCommand };