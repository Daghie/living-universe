"use strict";

// Process-local declarations, rebuilt by the owner of each combat group.
// Namespaced group keys also allow future corporation or faction owners to
// declare relations without changing admission or sharing an operator kind.
// options.onChange(left, right): called once when a declaration really changes
// (port 261115.2: the process-wide instance wakes both groups' hulls).
function createCombatRelations(options = {}) {
  const pairs = new Map();
  const key = (left, right) => JSON.stringify([left, right].sort());
  function set(left, right, relation) {
    if (!left || !right || left === right) {
      throw new Error("Combat relations require two different group keys");
    }
    const previous = pairs.get(key(left, right)) || null;
    if (relation === null) pairs.delete(key(left, right));
    else if (["hostile", "friendly", "neutral"].includes(relation)) {
      pairs.set(key(left, right), relation);
    } else throw new Error("Unknown combat relation");
    if (previous !== relation && typeof options.onChange === "function") options.onChange(left, right);
  }
  function group(entity, controller) {
    return controller?.combatGroupID || entity?.combatGroupID || null;
  }
  function between(source, target, sourceController, targetController) {
    const left = group(source, sourceController);
    const right = group(target, targetController);
    if (!left || !right) return null;
    return left === right ? "friendly" : pairs.get(key(left, right)) || null;
  }
  return { set, between, clear: () => pairs.clear() };
}

// Port 261115.2: a settled fight re-checks only every 3-4.25 s; a changed declaration wakes both groups.
module.exports = {
  ...createCombatRelations({
    onChange: (left, right) => require("./npcThinkWake").wakeCombatGroups([left, right]),
  }),
  createCombatRelations,
};
