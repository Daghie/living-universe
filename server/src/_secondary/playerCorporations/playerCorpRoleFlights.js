"use strict";

// Item 87 lane B, phase P2: the ONE entry point lane A's window-start pass
// calls for the role flights (design §3: the intent is chosen at the window's
// start from the same planners, saved on the row, and the settle reads it).
//
// deps: { flights } - lane A's createCorpFlights(deps) instance - plus the
// optional now/log the role modules already take.
//
//   registerAll()                     - the three role handlers on `flights`
//   startFor(role, request)           - "combat" | "explorer" | "logistics"
//   startForMember(member, request)   - picks the role from the career
//   roleOf(member)                    - that role key
//
// request: { member, row, windowStartMs, windowEndMs, systemID, activity,
//            hullTypeID, at } (the planned pending supplies systemID/activity).
// A refused assignment returns { success: false, errorMsg, intent }: lane A
// books that window as virtual under the same key (design §3). Nothing here
// books money, ore or a loss.

const { createCorpCombatFlights } = require("./playerCorpCombatFlights");
const { createCorpExploreFlights } = require("./playerCorpExploreFlights");
const { createCorpSalvageFlights } = require("./playerCorpSalvageFlights");

const ROLE_OF_CAREER = Object.freeze({ combat: "combat", explorer: "explorer", logistics: "logistics" });

function roleOf(member) {
  return ROLE_OF_CAREER[String(member && member.careerRole || "")] || null;
}

function createCorpRoleFlights(deps = {}) {
  if (!deps.flights) throw new TypeError("createCorpRoleFlights requires flights (createCorpFlights)");
  const combat = createCorpCombatFlights(deps);
  const explorer = createCorpExploreFlights(deps);
  const logistics = createCorpSalvageFlights(deps);
  const byRole = Object.freeze({ combat, explorer, logistics });

  function startFor(role, request) {
    const module = byRole[role];
    if (!module) return { success: false, errorMsg: "CORP_ROLE_UNKNOWN" };
    return module.start(request);
  }

  return Object.freeze({
    combat, explorer, salvage: logistics, byRole,
    roleOf,
    registerAll() {
      return [combat.register(), explorer.register(), logistics.register()];
    },
    startFor,
    startForMember(member, request) {
      const role = roleOf(member);
      if (!role) return { success: false, errorMsg: "CORP_ROLE_UNKNOWN" };
      return startFor(role, { ...request, member });
    },
  });
}

module.exports = { createCorpRoleFlights, roleOf };
