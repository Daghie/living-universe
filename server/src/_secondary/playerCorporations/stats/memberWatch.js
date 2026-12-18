"use strict";

// Member history events that have no single place to hook (build plan step
// 14): a career change, a new ladder step reached, a new ship in the hangar
// and the skill in training. Each poll compares every active member with
// what the last poll saw; the first sight of a member records nothing (no
// back-fill).
//
// createMemberWatch({ listMembers, describe, record })
//   listMembers() -> member records (store.listMembers({}))
//   describe(member) -> { careerTitle, step: { step, label } | null, training: { typeID, level, name } | null, levelOf?(typeID) -> trained level }
//   record(corporationID, characterID, kind, text)
// poll() never throws.

const LEVELS = ["", "I", "II", "III", "IV", "V"];

function createMemberWatch({ listMembers, describe, record, log = null }) {
  const seen = new Map(); // characterID -> snapshot

  function snapshot(member) {
    const info = describe(member) || {};
    const hulls = new Map();
    for (const hull of Array.isArray(member.hangar) ? member.hangar : []) {
      if (hull && hull.hullID) hulls.set(hull.hullID, String(hull.name || "ship"));
    }
    return {
      career: member.careerRole || null,
      careerTitle: info.careerTitle || member.careerRole || "",
      step: info.step ? Number(info.step.step) || 0 : 0,
      stepLabel: info.step ? String(info.step.label || "") : "",
      hulls,
      training: info.training ? { typeID: info.training.typeID, level: info.training.level, name: info.training.name } : null,
      levelOf: typeof info.levelOf === "function" ? info.levelOf : null,
    };
  }

  function compare(member, before, now) {
    const say = (kind, text) => record(member.corporationID, member.characterID, kind, text);
    if (before.career !== now.career) say("career", `Career changed to ${now.careerTitle}`);
    else if (now.step > Math.max(before.step, before.highStep || 0)) say("step", `Reached ${now.stepLabel || `step ${now.step}`}`);
    for (const [hullID, name] of now.hulls) if (!before.hulls.has(hullID)) say("ship_taken", `Took a ${name}`);
    const was = before.training;
    const is = now.training;
    if (was && (!is || is.typeID !== was.typeID || is.level !== was.level)) {
      // Only when the old step really completed: a career change or a plan edit also moves the training on.
      const done = !now.levelOf || (Number(now.levelOf(was.typeID)) || 0) >= was.level;
      if (done) say("training_done", `Trained ${was.name} ${LEVELS[was.level] || was.level}`);
    }
    if (is && (!was || is.typeID !== was.typeID)) say("training_started", `Started training ${is.name}`);
  }

  function poll() {
    let members = [];
    try {
      members = (listMembers() || []).filter((member) => member && member.state === "active");
    } catch (error) {
      if (log) log.warn(`[memberWatch] members unreadable: ${error.message}`);
      return;
    }
    const live = new Set();
    for (const member of members) {
      live.add(member.characterID);
      try {
        const now = snapshot(member);
        const before = seen.get(member.characterID);
        if (before) compare(member, before, now);
        // The highest step seen, so climbing back after a plan edit dropped the
        // member a step is not recorded as reaching it again.
        now.highStep = Math.max(now.step, before && before.career === now.career ? before.highStep || before.step : 0);
        seen.set(member.characterID, now);
      } catch (error) {
        if (log) log.warn(`[memberWatch] member ${member.characterID}: ${error.message}`);
      }
    }
    for (const characterID of [...seen.keys()]) if (!live.has(characterID)) seen.delete(characterID);
  }

  return Object.freeze({ poll });
}

module.exports = { createMemberWatch };
