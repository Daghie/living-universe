"use strict";

// Group identity and placement remain the group's authority. A supplied roster
// names the exact current fits for those slots, including retained/replaced
// pilots whose doctrine no longer matches the original group template.
//
// One roster entry beyond the group is the wing logistics pilot (owner 31 Oct 2026): the lore plan
// adds it to a wing after the group was chosen. It is the last roster entry; the group still
// decides the first N slots.
const WING_LOGISTICS_EXTRA = 1;
function createNpcGroupProfiles(d) {
  return function resolve(result, profileIDs) {
    if (!result.success || !result.data) return result;
    const slots = result.data.definitions.length;
    if (profileIDs.length < slots || profileIDs.length > slots + WING_LOGISTICS_EXTRA) {
      return { success: false, errorMsg: "NPC_PROFILE_OVERRIDE_COUNT_MISMATCH" };
    }
    const definitions = [];
    for (const id of profileIDs) {
      const profileID = String(id || "").trim();
      const definition = profileID && d.buildDefinition(profileID);
      if (!definition || definition.profile.profileID !== profileID) {
        return { success: false, errorMsg: "NPC_PROFILE_OVERRIDE_INVALID" };
      }
      definitions.push(definition);
    }
    return { ...result, data: { ...result.data, definitions } };
  };
}

module.exports = { createNpcGroupProfiles };
