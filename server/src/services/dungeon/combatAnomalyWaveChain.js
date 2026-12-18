"use strict";

// Older researched anomaly packs retained the heuristic commander encounters
// after replacing the ordinary waves. Their old keys and prerequisites still
// described the discarded schedule. Repair only that identifiable legacy shape;
// reviewed optional groups and already valid schedules retain their identities.
function repairResearchedChanceWaveChain(populationHints) {
  const encounters = populationHints?.encounters;
  if (populationHints?.waveModel?.populationAuthority !== "researched" || !Array.isArray(encounters)) return null;
  const legacyChance = plan => plan?.chanceGroup === true && plan.wavePosition === "chance" &&
    plan.provenance?.order === "reconstructed_wave_order" &&
    plan.provenance?.trigger === "reconstructed_previous_wave_cleared";
  const chances = encounters.filter(legacyChance);
  const regular = encounters.filter(plan => !legacyChance(plan));
  if (!chances.length || !regular.length || regular.some(plan => !plan?.key)) return null;
  const regularKeys = new Set(regular.map(plan => plan.key));
  if (regularKeys.size !== regular.length) return null;
  const keyCounts = new Map();
  for (const plan of encounters) keyCounts.set(plan.key, (keyCounts.get(plan.key) || 0) + 1);
  const malformed = chances.some(plan => keyCounts.get(plan.key) > 1 ||
    [plan.prerequisiteKey, ...(plan.prerequisiteKeys || [])].filter(Boolean).some(key => !keyCounts.has(key)));
  if (!malformed) return null;

  const occupiedKeys = new Set(encounters.map(plan => plan.key));
  const tail = regular.reduce((last, plan) => Number(plan.waveIndex) >= Number(last.waveIndex) ? plan : last);
  const firstWaveIndex = Math.max(...regular.map(plan => Number(plan.waveIndex) || 1)) + 1;
  let prerequisiteKey = tail.key;
  const rekeyedPlans = [];
  const replacements = new Map(chances.map((plan, index) => {
    const baseKey = `chance_wave_${index + 1}`;
    let key = baseKey;
    for (let suffix = 2; occupiedKeys.has(key); suffix += 1) key = `${baseKey}_${suffix}`;
    occupiedKeys.add(key);
    const replacement = { ...plan, key, label: `Wave ${firstWaveIndex + index} (commander chance)`, waveIndex: firstWaveIndex + index,
      trigger: "wave_cleared", prerequisiteKey, prerequisiteKeys: [] };
    rekeyedPlans.push({ previousKey: plan.key, key, waveIndex: replacement.waveIndex, prerequisiteKey,
      regularKeyCollision: regularKeys.has(plan.key) });
    prerequisiteKey = key;
    return [plan, replacement];
  }));
  return {
    populationHints: { ...populationHints, encounters: encounters.map(plan => replacements.get(plan) || plan) },
    rekeyedPlans,
  };
}

function buildResearchedChanceWaveStateRepair(instance, template) {
  if (!["combat_anomaly", "drone_anomaly"].includes(template?.spawnFamilyKey)) return null;
  const spawnState = instance.spawnState || {};
  const repair = repairResearchedChanceWaveChain(spawnState.populationHints || template.populationHints);
  if (!repair) return null;
  const states = { ...spawnState.encounterStatesByKey };
  const copiedKeys = new Set();
  for (const plan of repair.rekeyedPlans) {
    // A colliding old key belongs to the guaranteed wave, which was processed
    // first. Do not copy its state to a commander or replay any ordinary rats.
    // Unique old commander states retain their live IDs, deaths and failed rolls.
    const previous = states[plan.previousKey];
    if (!previous || plan.regularKeyCollision || copiedKeys.has(plan.previousKey)) continue;
    states[plan.key] = { ...previous, key: plan.key, waveIndex: plan.waveIndex,
      prerequisiteKey: plan.prerequisiteKey };
    copiedKeys.add(plan.previousKey);
  }
  return { spawnState: { ...spawnState, populationHints: repair.populationHints, encounterStatesByKey: states } };
}

module.exports = { repairResearchedChanceWaveChain, buildResearchedChanceWaveStateRepair };
