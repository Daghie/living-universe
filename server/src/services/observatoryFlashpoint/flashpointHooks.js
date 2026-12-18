"use strict";

// Engine-facing ports. World bootstrap installs the encounter before a pilot
// can enter a scene; unrelated gameplay does not load the encounter runtime.
let installed = null;
const scoped = value => value && typeof value === "object" &&
  (value.flashpointInstanceID || value.siteFamily === "observatory_flashpoint" ||
    value.templateID === "evejs:observatory-flashpoint");
function unavailable(args) {
  if (args.some(scoped)) throw new Error("OBSERVATORY_FLASHPOINT_NOT_INSTALLED");
}
const defaults = {
  isSite: () => false,
  tick: (...args) => { unavailable(args); return false; },
  initializeActor: (...args) => { unavailable(args); return false; },
  canDamage: (...args) => { unavailable(args); return true; },
  damageMultiplier: (...args) => { unavailable(args); return 1; },
  noteDamage: unavailable,
  noteRepair: unavailable,
  destroyed: (...args) => { unavailable(args); return false; },
  gatePreflight: (...args) => { unavailable(args); return null; },
  gateClaim: unavailable,
  openCache: (...args) => { unavailable(args); return null; },
  processTrade: () => ({ success: false, errorMsg: "OBSERVATORY_FLASHPOINT_NOT_INSTALLED" }),
  isSupportedCache: () => false,
  shipModifiers: () => [],
  moduleSources: () => [],
  mergeClientDbuffState: (_entity, entries) => entries,
  isWarpBlocked: () => false,
  isMicroJumpBlocked: () => false,
  isCloakBlocked: () => false,
  acceptsAssistance: () => false,
  canComplete: (...args) => { unavailable(args); return true; },
  values: () => null,
  beforePurge: unavailable,
  restoreScene: unavailable,
  restoreLootEntity: () => false,
  removeLootEntity: () => false,
  releaseScene: unavailable,
  recoverPending: () => Promise.resolve(),
};
// Defaults above receive a rest array except these no-result callbacks.
for (const key of ["noteDamage", "noteRepair", "gateClaim", "beforePurge", "restoreScene", "releaseScene"])
  defaults[key] = (...args) => unavailable(args);
function install(runtime) {
  if (Object.keys(defaults).some(key => typeof runtime?.[key] !== "function"))
    throw new Error("OBSERVATORY_FLASHPOINT_HOOKS_INCOMPLETE");
  if (installed && installed !== runtime) throw new Error("OBSERVATORY_FLASHPOINT_ALREADY_INSTALLED");
  installed = runtime;
}
module.exports = { install, ...Object.fromEntries(Object.entries(defaults).map(([key, fallback]) =>
  [key, (...args) => installed ? installed[key](...args) : fallback(...args)])) };
