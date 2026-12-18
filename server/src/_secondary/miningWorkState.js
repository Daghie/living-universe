"use strict";

// What a mining hull does all day is not a fight (#334). A physical wing keeps its lasers cycling
// on a rock, its command bursts up and sometimes a survey scan running; the combat pin reads any
// active module or locked target as combat, so a wing at work was held "in combat" for as long as
// it worked. These two questions let the pin tell the work from the fight:
//   - isWorkEffect: a mining laser, a command burst or a survey scan;
//   - isWorkTarget: a lock on something that can only be mined, never shot.
// Anything this cannot prove is work (an unknown effect, a target the scene no longer holds)
// stays combat, which is what the pin did before.
function createMiningWorkState(d) {
  function isWorkEffect(effect) {
    return Boolean(effect) && (effect.miningEffect === true || effect.commandBurstEffect === true ||
      d.isSurveyEffect(effect));
  }
  function isWorkTarget(scene, targetID) {
    const target = scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(Number(targetID)) : null;
    return Boolean(target) && d.isMineable(target);
  }
  return { isWorkEffect, isWorkTarget };
}

module.exports = { createMiningWorkState };
