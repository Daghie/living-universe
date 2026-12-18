"use strict";

// Every extension point the core emits. The host rejects anything not listed
// here, because a mistyped point name in a notify() is a silent no-op: the mod
// stops working and nothing reports it.
//
// Names describe an EveJS event, never a mod's function. That is the whole
// reason these can stay in stock code across releases.
const POINTS = Object.freeze({
  SPACE_SCENE_OBSERVED: "space.scene.observed",
  SPACE_SCENE_UNOBSERVED: "space.scene.unobserved",
  SPACE_ENTITY_DESTROYED: "space.entity.destroyed",
  SPACE_SESSION_DETACHING: "space.session.detaching",
  SPACE_TICK_AMBIENT: "space.tick.ambient",
  SPACE_TICK_TELEMETRY: "space.tick.telemetry",
});

const DECLARED = new Set(Object.values(POINTS));

module.exports = { POINTS, DECLARED };
