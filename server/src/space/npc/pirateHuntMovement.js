"use strict";

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
function offset(origin, reference, meters) {
  const length = distance(origin, reference) || 1;
  const direction = distance(origin, reference) ? {
    x: (reference.x - origin.x) / length,
    y: (reference.y - origin.y) / length,
    z: (reference.z - origin.z) / length,
  } : { x: 1, y: 0, z: 0 };
  return { x: origin.x + direction.x * meters, y: origin.y + direction.y * meters,
    z: origin.z + direction.z * meters };
}

// A tackle run has one outbound leg and one return to a copied sighting.
// Failure to warp (including a point on the scout) leaves normal combat free
// to approach and shoot. It never starts another outbound leg for this hunt.
function createPirateHuntMovement({ warp, canSee, pointRange }) {
  function committed(scene, entity, controller, order, now, engagedTarget = null) {
    if (!order.role || !order.huntID) return false;
    // A warp order waiting in the movement queue (EveJS 261028) is a warp already under way.
    if (entity.mode === "WARP" ||
      (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity))) return true;
    const target = scene.getEntityByID(order.targetID);
    const visible = target && canSee(entity, target, now);
    // A hostile this hull is already fighting that is not the one the hunt named. Every warp
    // below abandons it, and leaving a fight already in progress to go and start the same fight
    // somewhere else is the "they warped off while I was shooting them" report.
    const otherFight = Boolean(engagedTarget &&
      Number(engagedTarget.itemID) !== Number(order.targetID));
    let run = controller.pirateTackleRun;
    if (order.role === "tackle") {
      if (!run || run.huntID !== order.huntID || run.targetID !== order.targetID) {
        // Ahead of the run being stamped, not after it. A tackle run is one
        // outbound leg per hunt and stamping it is what spends that leg, so
        // deferring the run for a fight in progress has to leave the hull able
        // to make it later -- otherwise "wait, you are busy" reads as "you have
        // already been".
        if (otherFight) return false;
        if (!visible) {
          const report = order.report;
          if (!["sighting", "probe"].includes(report?.source) || !report.location?.position ||
              (report.preciseUntilMs || report.observedAtMs + 10000) <= now) return false;
          const result = warp(scene, entity, controller, offset(report.location.position, entity.position, 1000), { nowMs: now });
          if (result.success) controller.pirateTackleRun = { huntID: order.huntID,
            targetID: order.targetID, position: { ...report.location.position }, stage: "done" };
          return result.handled;
        }
        run = controller.pirateTackleRun = { huntID: order.huntID, targetID: order.targetID,
          position: { ...target.position }, stage: "done" };
        if (distance(entity.position, target.position) <= pointRange(entity)) return false;
        const result = warp(scene, entity, controller, offset(target.position, entity.position, 1000000), { nowMs: now });
        if (result.success) { run.stage = "return"; return true; }
        return false;
      }
      if (run.stage === "return") {
        // Use a new sighting only if this hull can actually see the target.
        if (visible) run.position = { ...target.position };
        const result = warp(scene, entity, controller, offset(run.position, entity.position, 1000), { nowMs: now });
        if (result.success) { run.stage = "done"; return true; }
      }
      return false;
    }
    const rendezvous = order.rendezvous;
    if (!rendezvous?.position || now - rendezvous.observedAtMs > 60000) return false;
    // Reinforcements regroup at the staging point. A hull with a live hostile on its own grid is
    // not a reinforcement waiting to be called in; it is already in the fight it was sent to.
    if (engagedTarget) return false;
    if (visible && distance(entity.position, target.position) < 150000) return false;
    if (distance(entity.position, rendezvous.position) < 150000) return false;
    return warp(scene, entity, controller, rendezvous.position, {
      nowMs: now, stateObject: controller, cooldownField: "_pirateResponseWarpAtMs", cooldownMs: 15000,
    }).handled;
  }
  return { committed };
}

module.exports = { createPirateHuntMovement, offset };
