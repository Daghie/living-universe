"use strict";

// Captures which Living Universe hooks space/runtime.js fires, with what arguments.
// The verify*.js suite covers mod features; nothing else covers the hook contract
// itself, which is exactly what the seam refactor changes.
//
//   node scripts/characterizeSpaceRuntimeHooks.js --capture   write the baseline
//   node scripts/characterizeSpaceRuntimeHooks.js             compare against it

process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
process.env.EVEJS_PERSISTENCE_WORKER = "0";
// The three hireling hooks and the family-estate hook are config-gated. Without
// these the harness captures an empty baseline and reports success forever.
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "true";
process.env.EVEJS_INDUSTRIAL_HIRELINGS_ENABLED = "true";
process.env.EVEJS_INDUSTRIAL_HIRELINGS_REMOTE_SITES_ENABLED = "true";
process.env.EVEJS_FAMILY_ESTATE_ENABLED = "true";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");

const BASELINE = path.join(
  __dirname, "..", "..", "tools", "xeve-port", "characterization-baseline.json",
);

const observed = [];
const record = (hook) => (...args) => {
  observed.push({ hook, arity: args.length, argKinds: args.map(describe) });
};

// #129: the ownership contract. A hook owns WHICH object it is handed (the space runtime, a scene, a
// session, an entity with the keys its consumer reads) and the exact shape of the options built for it. It does not own the private
// fields a scene or the runtime gains over time: fingerprinting every key of those made the baseline go
// red whenever runtime.js or a scene added a field (_universeDungeonSitesInitialized, ...), with no hook
// change at all. Passing a different object, reordering arguments, dropping an owned entity key or
// changing an options shape still fails the comparison; so does a hook that stops firing.
let spaceRuntimeRef = null;
function isScene(value) {
  return Boolean(value && typeof value === "object" && Number.isFinite(Number(value.systemID)) &&
    value.sessions instanceof Map && typeof value.spawnDynamicEntity === "function");
}
const ENTITY_OWNED_KEYS = Object.freeze(["familyEstatePrologue", "familyEstatePrologueCharacterID", "itemID"]);
const isEntity = value => "itemID" in value && "typeID" in value && "kind" in value && "position" in value;
const isSession = value => "clientID" in value && "characterID" in value;
function describe(value) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  if (value instanceof Map) return "map";
  if (typeof value !== "object") return typeof value;
  if (spaceRuntimeRef && value === spaceRuntimeRef) return "<spaceRuntime>";
  if (isScene(value)) return "<scene>";
  // A space entity and a client session also gain runtime fields (bubbleID, publicGridKey, ballpark
  // rebase marks, ...). A hook owns only what its consumer reads: the family-estate hook reads these three.
  if (isEntity(value)) {
    return `<entity:${ENTITY_OWNED_KEYS.filter(key => key in value).join(",")}>`;
  }
  if (isSession(value)) return "<session>";
  // Structural fingerprint, not contents: contents carry timestamps and IDs
  // that differ per run and would make the baseline useless.
  return "{" + Object.keys(value).sort().join(",") + "}";
}

// Stub every module the hooks lazy-require, BEFORE requiring runtime.js.
// runtime.js resolves them through require(path.join(__dirname, id)), so an
// entry planted in require.cache under the resolved filename intercepts the
// call without the real module ever loading.
function stub(relativeId, shape) {
  const resolved = require.resolve(path.join(__dirname, "..", "src", "space", relativeId));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: shape, children: [], paths: [],
  };
}

stub("../services/industrialHirelings/industrialHirelingSceneLifecycle", {
  handleSceneObserved: record("industrialHireling.sceneObserved"),
  handleSceneUnobserved: record("industrialHireling.sceneUnobserved"),
});
stub("../services/industrialHirelings/industrialHirelingRuntime", {
  getDefaultIndustrialHirelingRuntime: () => ({
    handleEmployerSessionDetaching: record("industrialHireling.sessionDetaching"),
  }),
});
stub("../services/estate/familyEstatePrologueRuntime", {
  handleCombatEntityDestroyed: record("familyEstate.entityDestroyed"),
});
// One host call replaced the two per-runtime try/catch blocks, so the hook this
// records is the host's. The per-module dispatch inside it is covered by
// server/tests/livingModuleHost.test.js, which does not need a live runtime.
stub("./npc/ambientTraffic/livingModuleHost", {
  getDefaultLivingModuleHost: () => ({ tickAll: record("livingModuleHost.tickAll") }),
});
stub("./runtimePerformanceTelemetry", { maybeCapture: record("telemetry.maybeCapture") });

const spaceRuntime = require("../src/space/runtime");
spaceRuntimeRef = spaceRuntime;

// The hooks are called directly by runtime.js, so requiring it is enough. If
// they ever move behind the extension host again, this harness must also run
// the registering secondary service's exec() - without it every notify() lands
// on an empty listener list and the harness captures nothing while reporting
// success.

// runtime.js starts a 100 ms interval on load. Left running it fires the two
// tick hooks on its own schedule, so the capture count depends on how long the
// process happened to take. Stop it before driving anything.
if (spaceRuntime._tickHandle) {
  clearInterval(spaceRuntime._tickHandle);
  spaceRuntime._tickHandle = null;
}

// --- drive the hook paths -------------------------------------------------
// Each helper exercises one hook and nothing else. The point is the hook
// contract, not the surrounding simulation.

const JITA = 30000142;
// A second system for the unobserved driver. Sharing one scene with the attach
// driver leaves a session in scene.sessions, and the unobserved hook only fires
// when that map empties - the two drivers would silently cancel each other.
const PERIMETER = 30000144;
const drivers = [];
function drive(name, fn) {
  try {
    fn();
    drivers.push(`${name}:ok`);
  } catch (error) {
    drivers.push(`${name}:threw`);
    console.error(`  driver ${name} threw: ${error.message}`);
  }
}

// attachSession fires the scene-observed hook unconditionally once the scene
// exists and scene.attachSession has returned. reconcileUniverseSites:false
// skips the universe-site preparation, which is a long gameStore walk and is
// not on the hook's path.
drive("sceneObserved", () => {
  spaceRuntime.attachSession(
    { clientID: "characterization-attach", characterID: 0, solarsystemid: JITA },
    { itemID: 900000001, typeID: 670, spaceState: { position: { x: 0, y: 0, z: 0 } } },
    { systemID: JITA, reconcileUniverseSites: false, broadcast: false },
  );
});

// The family-estate hook sits in destroyCombatEntity, past the wreck attempt.
// A dynamic ship entity with no owning session and no gameStore item fails the
// wreck path and takes the transient fallback, which fires the hook.
drive("entityDestroyed", () => {
  const scene = spaceRuntime.ensureScene(JITA);
  const entity = {
    itemID: 900000002,
    typeID: 670,
    kind: "ship",
    ownerID: 0,
    familyEstatePrologue: true,
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    mode: "STOP",
  };
  scene.spawnDynamicEntity(entity, { broadcast: false });
  spaceRuntime._testing.destroyCombatEntityForTesting(scene, entity, {
    destructionNowMs: 1,
    attackerEntity: null,
    destructionReason: "characterization",
  });
});

// detachSession fires the employer-detach hook before it looks up a scene, so a
// session pointing at a system with no scene reaches the hook and nothing else.
drive("sessionDetaching", () => {
  spaceRuntime.detachSession(
    { clientID: "characterization", characterID: 0, _space: { systemID: 1, shipID: 0 } },
    { lifecycleReason: "characterization" },
  );
});

// disembarkSession fires the unobserved hook whenever the scene is left with no
// sessions. An empty scene and an unattached session is the shortest route.
drive("sceneUnobserved", () => {
  const scene = spaceRuntime.ensureScene(PERIMETER);
  spaceRuntime.disembarkSession(
    { clientID: "characterization", characterID: 0, _space: { systemID: scene.systemID, shipID: 0 } },
    {},
  );
});

drive("tickHooks", () => {
  spaceRuntime.tick();
});

// --- capture or compare ---------------------------------------------------
const summary = {
  hooks: [...new Set(observed.map((o) => o.hook))].sort(),
  calls: observed.map((o) => `${o.hook}(${o.argKinds.join(", ")})`).sort(),
  drivers: drivers.slice().sort(),
};

if (process.argv.includes("--capture")) {
  fs.writeFileSync(BASELINE, JSON.stringify(summary, null, 2) + "\n");
  console.log(`captured ${summary.calls.length} hook calls across ${summary.hooks.length} hooks`);
  console.log(summary.hooks.join("\n"));
  console.log(summary.drivers.join("\n"));
} else {
  const expected = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
  assert.deepEqual(summary.hooks, expected.hooks, "the set of hooks that fire changed");
  assert.deepEqual(summary.calls, expected.calls, "hook call signatures changed");
  assert.deepEqual(summary.drivers, expected.drivers, "a driver stopped reaching its hook");
  console.log(`characterization OK: ${summary.calls.length} calls, ${summary.hooks.length} hooks`);
}

process.exit(process.exitCode || 0);
