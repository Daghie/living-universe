"use strict";

// Synchronous owner-phase events for new secondary services. Existing Living
// Universe dispatch stays independent. See docs/MOD-API.md for arguments and
// timing; listeners must keep bounded work on this thread.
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
