"use strict";

// Skills for flying a ship already held, and the step a member has held.
// A plan's skills gate moving up to a step, not flying a ship held, so a CEO
// adding a skill to an earlier plan never grounds a pilot. A rung with a fit
// is flown on its fit's own skills, even when the fit needs none; a rung
// without one falls back to the plan skills.
function flightRequirements(rung) {
  if (!rung) return [];
  if (rung.fit && Array.isArray(rung.fitRequirements)) return rung.fitRequirements;
  return rung.requirements || [];
}

// The highest step of its current career the member has held, -1 if unknown.
// A step is an index into the career's ladder, so renaming or removing fits
// there can shift it.
function heldIndexOf(member) {
  if (!member) return -1;
  if (member.maxHeldRungCareer && member.maxHeldRungCareer !== member.careerRole) return -1;
  return Number.isFinite(Number(member.maxHeldRungIndex)) ? Number(member.maxHeldRungIndex) : -1;
}

module.exports = { flightRequirements, heldIndexOf };
