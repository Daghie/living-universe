"use strict";

// +810 global combat missions (owner REQ 25 Nov 2026, plan P5): the words of every global group. The site
// text is GENERATED per (group, base design, job, level) from the block-1 design templates (combatText.js),
// a per-group lexicon and three level-band briefing lines. No mission text is written by hand: the only
// per-group words are the lexicon nouns below (the group's name, its force/formation nouns), and the
// briefing flourish is three shared templates filled with them, so the 13 groups never share a sentence.
//
// Tokens, filled per group by the builder:
//   {pirate}      modifier form for titles and descriptions  "Amarr Navy", "Mordu's Legion"
//   {thePirates}  the group in a sentence  "the Amarr Navy deserters", "Mordu's Legion"
//   {ThePirates}  the same at the start of a sentence
//   {aPirate}     article + modifier (adjective positions only)  "an Amarr Navy", "a Mordu's Legion"
//   {forces}      plural force noun  "Amarr Navy deserters", "Sleeper ships"
//   {force}       singular formation  "Amarr Navy deserter squadron", "Sleeper force"
//   {target}      the target structure's name (Destroy job), {item} the item to bring back (Recover job).
// The build fails on any token left over and on a group without a lexicon.

const { DESIGN_TEXT, bandOf } = require("./combatText");

// One lexicon per group (contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS order). The empire groups are named by
// their fleet (the reference hulls are Navy/Fleet hulls); the Amarr block-2 key stays "deserters". Their
// {pirate}/{aPirate} forms carry "Deserter" so a title or "every {pirate} ship" never reads as the loyal navy.
const GROUP_WORDS = Object.freeze({
  mordu: Object.freeze({ pirate: "Mordu's Legion", thePirates: "Mordu's Legion", ThePirates: "Mordu's Legion",
    aPirate: "a Mordu's Legion", forces: "Mordu's Legion ships", force: "Mordu's Legion strike group" }),
  mercs: Object.freeze({ pirate: "Mercenary Raider", thePirates: "the mercenary raiders",
    ThePirates: "The mercenary raiders", aPirate: "a mercenary raider", forces: "mercenary raider bands",
    force: "mercenary raider company" }),
  deserters: Object.freeze({ pirate: "Imperial Navy Deserter", thePirates: "the Amarr Navy deserters",
    ThePirates: "The Amarr Navy deserters", aPirate: "an Imperial Navy Deserter", forces: "Amarr Navy deserters",
    force: "Amarr Navy deserter squadron" }),
  eom: Object.freeze({ pirate: "Equilibrium of Mankind", thePirates: "the Equilibrium of Mankind",
    ThePirates: "The Equilibrium of Mankind", aPirate: "an Equilibrium of Mankind",
    forces: "Equilibrium of Mankind fanatics", force: "Equilibrium of Mankind cell" }),
  clones: Object.freeze({ pirate: "Clone Soldier", thePirates: "the clone soldiers", ThePirates: "The clone soldiers",
    aPirate: "a clone soldier", forces: "clone soldier squads", force: "clone soldier platoon" }),
  incursion: Object.freeze({ pirate: "Sansha Incursion", thePirates: "the Sansha incursion forces",
    ThePirates: "The Sansha incursion forces", aPirate: "a Sansha incursion", forces: "Sansha incursion forces",
    force: "Sansha incursion fleet" }),
  trig: Object.freeze({ pirate: "Triglavian", thePirates: "the Triglavian Collective",
    ThePirates: "The Triglavian Collective", aPirate: "a Triglavian", forces: "Triglavian warfleets",
    force: "Triglavian warfleet" }),
  sleepers: Object.freeze({ pirate: "Sleeper", thePirates: "the Sleepers", ThePirates: "The Sleepers",
    aPirate: "a Sleeper", forces: "Sleeper ships", force: "Sleeper force" }),
  drifters: Object.freeze({ pirate: "Drifter", thePirates: "the Drifters", ThePirates: "The Drifters",
    aPirate: "a Drifter", forces: "Drifter ships", force: "Drifter fleet" }),
  caldari_deserters: Object.freeze({ pirate: "Caldari Navy Deserter", thePirates: "the Caldari Navy deserters",
    ThePirates: "The Caldari Navy deserters", aPirate: "a Caldari Navy Deserter", forces: "Caldari Navy deserters",
    force: "Caldari Navy deserter squadron" }),
  minmatar_deserters: Object.freeze({ pirate: "Republic Fleet Deserter", thePirates: "the Republic Fleet deserters",
    ThePirates: "The Republic Fleet deserters", aPirate: "a Republic Fleet Deserter", forces: "Republic Fleet deserters",
    force: "Republic Fleet deserter squadron" }),
  gallente_deserters: Object.freeze({ pirate: "Federation Navy Deserter", thePirates: "the Federation Navy deserters",
    ThePirates: "The Federation Navy deserters", aPirate: "a Federation Navy Deserter", forces: "Federation Navy deserters",
    force: "Federation Navy deserter squadron" }),
  renegades: Object.freeze({ pirate: "Renegade", thePirates: "the renegades", ThePirates: "The renegades",
    aPirate: "a renegade", forces: "renegade outfits", force: "renegade band" }),
});

// One line per briefing band (local L1-2, organised L3, major L4-5), mixed into the briefing after the
// scene. Shared templates, filled with the group's own force nouns: P5 asks for generated per-group x band
// text, not 39 hand-written lines.
const BAND_LINES = Object.freeze([
  "Small groups of {forces} have been seen in this system. A local matter, but one that will grow.",
  "This is no raid: {forces} are running an organised operation, with supply lines and a chain of command behind it.",
  // FINAL-66 nit 1 (6 Dec 2026): deserter groups must read as deserters, never as the loyal navy, and the
  // singular item "a {force}" produced "a Amarr Navy deserter squadron" / "a Equilibrium of Mankind cell":
  // the plural form reads correctly for every group's force noun.
  "These are {forces}, and they are here to stay. Expect a fleet action, not a skirmish.",
]);

function poolPick(pool, designKey, job, variant) {
  let hash = 0;
  for (const ch of `${designKey}:${job}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return pool[(hash + variant) % pool.length];
}

function fill(template, tokens) {
  const text = String(template).replace(/\{(\w+)\}/g, (match, name) =>
    (Object.prototype.hasOwnProperty.call(tokens, name) ? tokens[name] : match));
  const left = text.match(/\{\w+\}/);
  if (left) throw new Error(`lu-mission-builder: token ${left[0]} left in "${text}"`);
  return text;
}

function capital(line) {
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function hasGroupText(groupKey) {
  return Object.prototype.hasOwnProperty.call(GROUP_WORDS, groupKey);
}

/** Title and agent lines of one (group, design, job, level); null for a group without a lexicon. */
function groupText(groupKey, designKey, job, { target = "", item = "", level = null } = {}) {
  const words = GROUP_WORDS[groupKey];
  if (!words) return null;
  const design = DESIGN_TEXT[designKey];
  if (!design || !design[job]) throw new Error(`lu-mission-builder: no text for ${designKey}/${job}`);
  const tokens = { ...words, target, item };
  const lines = design[job];
  const scene = fill(design.scene, tokens);
  const jobLine = fill(lines.job, tokens);
  const banded = level === null ? null : bandOf(level);
  const open = banded ? `${poolPick(banded.band.open, designKey, job, banded.variant)} ` : "";
  const flavour = banded ? ` ${capital(fill(BAND_LINES[banded.index], tokens))}` : "";
  const stakes = banded ? ` ${poolPick(banded.band.stakes, designKey, job, banded.variant)}` : "";
  const close = banded ? ` ${poolPick(banded.band.close, designKey, job, banded.variant)}` : "";
  const title = fill(lines.title, tokens) + (banded ? banded.band.titleSuffix : "");
  return {
    title,
    lines: {
      "messages.mission.offered.agentsays": `${open}${capital(scene)}${flavour}<br><br>${jobLine}${stakes}`,
      "messages.mission.briefing": `${open}${capital(scene)}${flavour} ${jobLine}${stakes}`,
      "messages.mission.accepted.agentsays": "Good. The bookmark is in your Agent Missions folder.",
      "messages.root.missioninprogress.agentsays": fill(lines.progress, tokens),
      "messages.mission.completed.agentsays": `${fill(lines.done, tokens)}${close}`,
      "messages.mission.declined.agentsays": "Very well. I will find another pilot for this.",
      "messages.mission.quitted.agentsays": capital(fill(lines.quit, tokens)),
    },
  };
}

module.exports = { GROUP_WORDS, BAND_LINES, hasGroupText, groupText };
