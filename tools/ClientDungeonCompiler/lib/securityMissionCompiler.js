"use strict";

// Content authoring only. This module never installs templates or offers missions.
const { compileDungeonIR, clone } = require("./dungeonCompiler");
const { buildEnvironmentProp, buildMiningRock, buildSentryEntry } = require("./anomalyPackCompiler");
const { buildOnslaught } = require("./onslaughtMission");
const { researchedMissionContract } = require("./researchedMissionContracts");
const productionPolicy = require("../../../server/src/config/productionMissionPolicy.json");
const { requireStaticJsonTable } = require("../../../server/src/services/_shared/staticJsonTableReader");
const rewardBaseline = require("../../../server/src/config/securityMissionRewardBaseline");
const standingBaseline = require("../../../server/src/config/securityMissionStandingBaseline");
const { ANOMIC_AGENT_LEVEL, isAnomicMission } = require("../../../server/src/config/securityMissionAnomic");
const { anomicAgentLevelEvidence, applyAnomicMissionEncounters } = require("../../../server/src/contentPacks/anomicMissionEncounters");

const CLIENT_BUILD = 3579973;
const SOURCE = `client_static_${CLIENT_BUILD}`;
const DEFAULT_SPAWN_SPREAD_METERS = 500;
const REWARD_SOURCE = "https://wiki.eveuniversity.org/Mission#Rewards";
const LEVEL_DEFAULTS = Object.freeze(Object.fromEntries([1, 2, 3, 4, 5].map((level) =>
  [level, { ...Object.fromEntries(["isk", "bonusISK", "baseLP", "bonusMinutes"].map((field) => [field, rewardBaseline.getLevel(level)[field]])),
    ...standingBaseline.getCompleted(null, level, rewardBaseline.getLevel(level).baseLP) }])));
const FALLBACK_POLICY = Object.freeze({
  countByLevel: [null, 3, 4, 5, 6, 8],
  hullByLevel: [null, "frigate", "destroyer", "cruiser", "battlecruiser", "battleship"],
  unknownEnemyFactionKey: "guristas",
});
const FACTIONS = Object.freeze({
  500010: "guristas", 500011: "angels", 500012: "blood", 500019: "sanshas",
  500020: "serpentis", 500025: "rogue_drones", 500001: "caldari",
  500002: "minmatar", 500003: "amarr", 500004: "gallente",
});
const POOLS = Object.freeze({
  guristas: "guristas_standard", angels: "angels_standard", blood: "blood_standard",
  sanshas: "sanshas_standard", serpentis: "serpentis_standard", rogue_drones: "rogue_drones_deadspace_pve",
});
const ENGINE_REF = { source: "engine_security_level_baseline", evidenceClass: "estimated", documentation: REWARD_SOURCE };
const LOG_REWARD_REF = { source: "TQ_reward_calibration", file: "server/src/config/securityMissionRewardBaseline.json", evidenceClass: "TQ_log_projection" };
const LOG_STANDING_REF = { source: "TQ_standing_calibration", file: "server/src/config/securityMissionStandingBaseline.json", evidenceClass: "TQ_log_standing_projection" };
const NONPRODUCTION_MISSIONS = Object.freeze({
  17192: { policyID: "security_qa_restricted_modules_17192", nativeDungeonID: 14222,
    nativeLocalizedName: "QA Restricted Modules Test Mission",
    reason: "Explicit native QA mission; excluded from the production gameplay catalog, retained in source inventory." },
});
// Curated inventory diagnostics, pinned with this compiler by the offline CLI.
// These are inspected source facts, never a runtime offer policy or agent input.
// See doc/security-missions/source-gap-investigation.md for the complete trace.
const INVESTIGATED_NATIVE_MISSIONS = Object.freeze({
  16414: { contentTemplate: "agent.missionTemplatizedContent_BasicKillMission", expirationTime: 10080,
    fixedLpRewardAlpha: 0, fixedLpRewardOmega: 0, hasStandingRewards: 1,
    killMission: { objectiveQuantity: 0 }, messages: { "messages.mission.briefing": 318170 }, nameID: 318163 },
  1198: { contentTemplate: "agent.missionTemplatizedContent_BasicKillMission", factionID: 500014,
    fixedLpRewardAlpha: 0, fixedLpRewardOmega: 0, hasStandingRewards: 1,
    killMission: { dungeonID: 279, objectiveQuantity: 0 }, messages: { "messages.mission.briefing": 127576 }, nameID: 54347 },
});
const INVESTIGATED_SOURCE_BUILDS = Object.freeze([
  { clientBuild: 3396210, directory: "work/client-extract/build3396210-verified/json",
    missions: "d5cd2e40e0ac2463cd595138569defc16f334d82aac3828d8a55b2bbcd025d60",
    dungeons: "e2724e9e0f56ea790c02f56737be80db5115e029d78671db9a5ba1e51c25913f",
    localization: "45819083474b75ea589b3d91b5a14a939489713e794d41a5d5e3b4297f814ddd",
    agenttypes: "42ee8371106d20c5998f2a4615abd9a0658d14a8da1d7271cbce940f66c2ea92" },
  { clientBuild: 3579973, directory: "work/client-extract/build3579973-verified-v1/json",
    missions: "eb3668632e0c40c6c163f1d436b3569b3882738dddba3c66ff5d064df10e0975",
    dungeons: "f90e474fd43708aadd6769c0aee4f42427d7c6ddb92449a0e64f9371d039bf21",
    localization: "db68a265e3f40a6ab9d57ce280ec7a5cbf4fd85bb225e41c0834e0ff93364b01",
    agenttypes: "42ee8371106d20c5998f2a4615abd9a0658d14a8da1d7271cbce940f66c2ea92" },
]);

function sameNativeRecord(actual, expected) {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object" || Array.isArray(actual) !== Array.isArray(expected)) return false;
  const keys = Object.keys(expected);
  return keys.length === Object.keys(actual).length && keys.every((key) => Object.hasOwn(actual, key) && sameNativeRecord(actual[key], expected[key]));
}

function investigatedSourceRefs(table, jsonPointer) {
  return INVESTIGATED_SOURCE_BUILDS.map((build) => ({ clientBuild: build.clientBuild,
    file: `${build.directory}/${table === "localization" ? "localization_fsd_en-us" : table}.json`,
    line: 1, jsonPointer, sha256: build[table] }));
}

function localizedBriefings(nativeMission, nativeLocalization, inputs) {
  return Object.fromEntries(Object.entries(nativeMission.messages || {}).map(([key, id]) =>
    [key, { messageID: id, text: localized(nativeLocalization, id, inputs) }]));
}

function investigatedOrdinaryAgentCoverage(missionID, nativeMission, dungeon, nativeLocalization, inputs) {
  if (missionID !== 1198 || !sameNativeRecord(nativeMission, INVESTIGATED_NATIVE_MISSIONS[1198]) ||
      dungeon.dungeonID !== 279 || dungeon.difficulty !== 1 || dungeon.dungeonNameID !== 113330 ||
      localized(nativeLocalization, dungeon.dungeonNameID, inputs) !== "Avenge A Fallen Comrade - Gallente lvl 1") return null;
  return { status: "no_matching_ordinary_agent", matchingOrdinaryAgentIDs: [],
    scope: "inspected_build3396210_basic_security_agents_for_native_faction_and_level",
    nativeIdentity: { missionID, dungeonID: 279, agentFactionID: 500014, agentLevel: 1 },
    nativeLevelEvidence: { dungeonDifficulty: dungeon.difficulty, dungeonNameID: dungeon.dungeonNameID,
      localizedDungeonName: localized(nativeLocalization, dungeon.dungeonNameID, inputs) },
    sourceRefs: [...investigatedSourceRefs("missions", "/1198"), ...investigatedSourceRefs("dungeons", "/279"),
      ...investigatedSourceRefs("localization", "/1/113330/0"),
      ...investigatedSourceRefs("agenttypes", "/2"),
      { clientBuild: 3396210, file: "work/client-extract/full-3396210/eve-online-client-static-data-3396210-jsonl/npccorporations.jsonl",
        sha256: "ebd88949ba0fa46a55d980189c2511687364d145996ebcf2b95fde8ec5ab64d4",
        factionID: 500014, corporationRows: [[1000129, 129], [1000270, 237], [1000271, 238], [1000276, 240], [1000277, 241]]
          .map(([corporationID, line]) => ({ corporationID, line })) },
      { clientBuild: 3396210, file: "work/client-extract/full-3396210/eve-online-client-static-data-3396210-jsonl/npccharacters.jsonl",
        sha256: "8dc486a43cf97e15c079922b75515b89395bb7447ed9746ded579f68efaaea32",
        inspectedCorporationIDs: [1000129, 1000270, 1000271, 1000276, 1000277], ordinaryAgentTypeID: 2, securityDivisionID: 24,
        agentRows: [[3015768, 7518, 2, 2], [3015769, 7519, 2, 2], [3015770, 7520, 2, 2],
          [3015771, 7521, 2, 2], [3015772, 7522, 2, 3], [3015773, 7523, 2, 2],
          [3017492, 9237, 6, 1], [3018525, 10266, 8, 4], [3018538, 10279, 8, 4]]
          .map(([agentID, line, agentTypeID, agentLevel]) => ({ agentID, line, agentTypeID, agentLevel,
            corporationID: 1000129, agentDivisionID: 24 })) }],
    validationTODO: "TODO: Obtain authoritative server mission-offer and agent-pool evidence. Native L1 identity is supported separately by the dungeon name; the inspected ordinary-agent pool has no match. Storyline agent 3017492 and scripted event agents 3018525/3018538 are not ordinary-agent substitutes. This inventory diagnostic neither proves the live offer pool nor changes admission or mission classification." };
}

function values(table) { return table instanceof Map ? [...table.values()] : Object.values(table || {}); }
function get(table, id) { return table instanceof Map ? table.get(Number(id)) ?? table.get(String(id)) : table && table[id]; }
function entries(table) { return table instanceof Map ? [...table.entries()] : Object.entries(table || {}); }
function normalized(value) { return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function urlKey(value) { return String(value || "").split("#")[0]; }
function todo(list, fieldPath, value, evidenceClass, sourceRefs, validationTODO) {
  list.push({ fieldPath, value: clone(value), evidenceClass, sourceRefs: clone(sourceRefs), validationTODO: `TODO: ${validationTODO}` });
}

// Retag only compiler-owned projections. Authored records retain JSON-level values.
function projection(value, clientBuild = CLIENT_BUILD) {
  if (Array.isArray(value)) return value.map((item) => projection(item, clientBuild));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    ["sourceFields", "rawDungeonRecord", "sourceDungeonFields", "nativeMission"].includes(key) ? clone(item)
      : key === "source" && typeof item === "string" && /^client_static_\d+$/.test(item) ? `client_static_${clientBuild}`
        : key === "clientBuild" ? clientBuild : projection(item, clientBuild),
  ]));
}

function localized(localization, id, inputs) {
  const table = Array.isArray(localization) && typeof localization[0] === "string" ? localization[1] : localization;
  const row = get(table, id) ?? get(inputs.localizationByID, id);
  return typeof row === "string" ? row : Array.isArray(row) ? row[0] : row && typeof row.text === "string" ? row.text : null;
}

function sourceRef(report, fact) {
  return { sourceURL: fact && fact.evidence && fact.evidence.sourceURL || report.url,
    sha256: fact && fact.evidence && fact.evidence.sha256 || report.fetch && report.fetch.sha256 || null,
    fetchUTC: fact && fact.evidence && fact.evidence.fetchUTC || report.fetch && report.fetch.fetchCompletedUTC || null,
    revisionID: fact && fact.evidence && fact.evidence.revisionID || report.fetch && report.fetch.revisionID || null,
    contentBlockIndex: fact && fact.evidence && fact.evidence.contentBlockIndex != null ? fact.evidence.contentBlockIndex : null };
}

function hullClass(text) {
  const name = normalized(text);
  return ["battlecruiser", "battleship", "destroyer", "cruiser", "frigate"].find((hull) => name.includes(hull)) || null;
}

function rosterFacts(report) {
  return (report.facts || []).filter((fact) => {
    const row = fact.observed || {};
    const shipClass = hullClass(row.shipClassText);
    const text = normalized(`${row.shipClassText || ""} ${row.rosterDescription || ""}`);
    return fact.kind === "roster_or_structure_count_row" && Number.isInteger(row.countMin) && row.countMin >= 0 &&
      Number.isInteger(row.countMax ?? row.countMin) && Number(row.countMax ?? row.countMin) > 0 && Number(row.countMax ?? row.countMin) >= row.countMin &&
      !/\b(structure|asteroid|sentry|battery|tower|container|stargate|acceleration gate)\b/.test(text) &&
      Boolean(shipClass || hullClass(text));
  });
}

function rosterRows(fact) {
  const observed = fact.observed;
  const text = observed.nameOrDescriptionText || "";
  const firstCount = text.search(/\d+\s*x/i);
  const counted = firstCount < 0 ? "" : text.slice(firstCount).replace(/\)\s*$/, "");
  const chunks = [...counted.matchAll(/(?:^|[,;]\s*)(\d+)\s*x\s*(.+?)(?=[,;]\s*\d+\s*x|$)/gi)];
  if (chunks.length < 2 || /\bor\b/i.test(text)) return [{ fact,
    count: Math.ceil((observed.countMin + (observed.countMax ?? observed.countMin)) / 2) }];
  const sum = chunks.reduce((total, match) => total + Number(match[1]), 0);
  if (sum < observed.countMin || sum > (observed.countMax ?? observed.countMin)) {
    throw new Error(`Compound roster counts disagree: ${JSON.stringify(text)} totals ${sum}, source outer range ${observed.countMin}..${observed.countMax ?? observed.countMin}. Repair source parsing instead of duplicating one NPC type.`);
  }
  return chunks.map((match) => ({ count: Number(match[1]), originalObserved: observed,
    fact: { ...fact, observed: { ...observed, countMin: Number(match[1]), countMax: Number(match[1]),
      nameOrDescriptionText: match[2], rosterDescription: `${observed.shipClassText || ""} ${match[2]}` } } }));
}

function chainPartNumber(text) {
  const match = String(text || "").match(/(?:part\s*)?(\d+)\s*(?:of|\/)\s*\d+|\bpart\s*(\d+)/i);
  return match ? Number(match[1] || match[2]) : null;
}

function isolateChain(facts, missionName, lead, todos) {
  const labels = [...new Set(facts.map((fact) => fact.context && fact.context.chainPartLabel).filter(Boolean))];
  if (!labels.length) return facts;
  const wanted = chainPartNumber(missionName) ?? chainPartNumber(lead.indexTitle);
  const matching = labels.filter((label) => wanted != null ? chainPartNumber(label) === wanted
    : normalized(label) === normalized(missionName));
  const selected = facts.filter((fact) => matching.includes(fact.context && fact.context.chainPartLabel));
  todo(todos, "/securityMission/wikiSelection/chainPart", matching, "provisional_interpretation", [{ sourceURL: lead.url }],
    selected.length ? "Validate chain-part identity; only matching labelled facts are used." : "Chain part cannot be matched safely; use native-anchor fallback rather than every part of the report.");
  return selected;
}

function selectWiki({ missionID, dungeonID, level, research, wikiCorpus, missionName, todos, profiles }) {
  const reports = Array.isArray(wikiCorpus) ? wikiCorpus : wikiCorpus && wikiCorpus.reports || [];
  const candidates = research && (research.rankedWikiCandidates || (research.selectedResearchLead ? [research.selectedResearchLead] : [])) || [];
  if (!research || Number(research.missionID) !== missionID || Number(research.dungeonID) !== dungeonID || Number(research.provisionalAgentLevel) !== level) {
    todo(todos, "/securityMission/wikiSelection", null, "unknown", [], "Missing or mismatched exact mission/dungeon/level research edge; use native-anchor fallback.");
    return { rosterSelection: null, metadataSelections: [] };
  }
  const matches = [];
  candidates.forEach((lead, rank) => {
    if (Number(lead.reportedLevel) !== level || lead.missionID != null && Number(lead.missionID) !== missionID ||
        lead.dungeonID != null && Number(lead.dungeonID) !== dungeonID) return;
    reports.filter((report) => urlKey(report.url) === urlKey(lead.url)).forEach((report) => {
      if (report.fetch && Number(report.fetch.status) !== 200) return;
      const scopedFacts = isolateChain(report.facts || [], missionName, lead, todos);
      matches.push({ lead, report, facts: rosterFacts({ facts: scopedFacts }), rank,
        mechanicFacts: scopedFacts.filter((fact) => fact.kind === "mechanic_statement"),
        metadataFacts: scopedFacts.filter((fact) => fact.kind === "report_metadata") });
    });
  });
  matches.sort((a, b) => a.rank - b.rank);
  const first = matches.find((match) => match.facts.length);
  const eligible = first && profiles ? matches.filter((match) => match.facts.length &&
    enemyFaction(match.lead.reportedEnemy) === enemyFaction(first.lead.reportedEnemy)) : [];
  const selected = eligible.find((match) => match.facts.every((fact) => {
    try { return rosterRows(fact).every((row) => {
      const resolved = resolveRosterName(row.fact.observed, profiles);
      return resolved.profile || resolved.unspecified;
    }); } catch (_error) { return false; }
  })) || first;
  if (selected && selected !== first) todo(todos, "/securityMission/wikiSelection/rosterSource", selected.report.url,
    "provisional_source_quality_selection", [sourceRef(first.report), sourceRef(selected.report)],
    "Validate report disagreement live. Prefer a same-enemy/level/chain report whose explicit NPC names resolve over a report with unresolved names. No different enemy faction or arbitrary substitute is selected.");
  todo(todos, "/securityMission/wikiSelection", { selectedURL: selected && selected.report.url || null, candidates },
    "provisional_interpretation", matches.map((match) => sourceRef(match.report)),
    "Validate report binding, variant, enemy disputes and conflicting candidates; prefer highest-ranked usable roster. Empty/missing reports require native-anchor fallback.");
  return { rosterSelection: selected || null, metadataSelections: matches };
}

function enemyFaction(text, nativeFactionID) {
  const name = normalized(text);
  if (/gurista|\bpith/.test(name)) return "guristas";
  if (/angel|\bgist/.test(name)) return "angels";
  if (/blood|\bcorpi|\bcorpum|\bcorpus/.test(name)) return "blood";
  if (/sansha|\bcenti|\bcentum|\bcentus/.test(name)) return "sanshas";
  if (/serpentis|\bcoreli|\bcorelum|\bcorelatis|core grand/.test(name)) return "serpentis";
  if (/drone|\balvi|\balvum|\balvus/.test(name)) return "rogue_drones";
  if (/mercenar/.test(name)) return "mercenary";
  if (/caldari|\bstate\b/.test(name)) return "caldari";
  if (/minmatar|\brepublic\b/.test(name)) return "minmatar";
  if (/amarr|\bimperial\b|ammatar/.test(name)) return "amarr";
  if (/gallente|\bfederation\b/.test(name)) return "gallente";
  return FACTIONS[nativeFactionID] || FALLBACK_POLICY.unknownEnemyFactionKey;
}

function expandedNames(text) {
  let raw = String(text || "").replace(/\s+/g, " ").trim();
  // Both report formats wrap type names, and attach display names/EWAR outside the wrapper.
  // Those are source syntax, not missing NPC identities.
  const bracketed = raw.match(/\[([^\[\]]+)\]/);
  if (bracketed) {
    const outside = raw.replace(bracketed[0], "").trim();
    const classOrNote = /^(?:(?:t1|elite)\s+)?(?:frigates?|destroyers?|cruisers?|battlecruisers?|battleships?|verify)$/i.test(bracketed[1]);
    return expandedNames(classOrNote ? outside : bracketed[1]);
  }
  const parenthesized = raw.match(/^\(([^()]*)\)/);
  if (parenthesized) raw = parenthesized[1];
  if (/\([^()]+\)/.test(raw) && !/\((?:named|name|trigger|web|scram|damp|jam|tracking|sensor|elite|frigate|cruiser|battleship)\b/i.test(raw)) {
    return [...new Set([raw.replace(/\(([^()]+)\)/g, "$1"), raw.replace(/\([^()]+\)/g, "")].flatMap(expandedNames))];
  }
  raw = raw.replace(/\s*\((?:named|name|trigger|web|scram|damp|jam|tracking|sensor)\b.*$/i, "")
    .replace(/\s*[-–]*\b(?:trigger|aggro)\b\??\s*$/i, "")
    .replace(/^decloaked\s+/i, "")
    .replace(/^(?:(?:elite|commander)\s+)?(?:battlecruisers?|battleships?|destroyers?|cruisers?|frigates?)\s+/i, "")
    .replace(/^\d+\s*x\s*/i, "").replace(/\s*x\s*\d+\s*$/i, "");
  const parts = raw.split(/\/|[,;]|\s+or\s+|\s+[-–]\s+/i).map((name) => name.trim()).filter(Boolean);
  if (!parts.length) return [];
  const prefix = parts[0].split(/\s+/).slice(0, -1).join(" ");
  const last = parts.at(-1).split(/\s+/);
  const familySuffix = /^(?:alvi|alvum|alvus|drone)$/i.test(last.at(-1)) ? last.at(-1) : "";
  const suffix = !parts[0].includes(" ") ? last.slice(1).join(" ") : familySuffix;
  const expanded = parts.map((name, index) => {
    let result = name;
    if (suffix && !normalized(result).endsWith(normalized(suffix)) && !normalized(result).startsWith(`${normalized(suffix)} `)) result += ` ${suffix}`;
    if (index > 0 && prefix && prefix.toLowerCase() !== familySuffix.toLowerCase() && (!name.includes(" ") || familySuffix && !normalized(result).startsWith(`${normalized(prefix)} `))) {
      result = `${prefix} ${result}`;
    }
    return result;
  });
  // Singularizing an explicit plural only adds an exact catalog lookup candidate.
  // It never invokes a nearest-name, faction or hull substitute.
  const candidates = [...expanded];
  for (const part of parts) {
    for (let suffixStart = 1; suffixStart < last.length; suffixStart++) {
      const tail = last.slice(suffixStart).join(" ");
      if (!normalized(part).endsWith(normalized(tail))) {
        candidates.push(`${part} ${tail}`);
        if (prefix && !normalized(part).startsWith(`${normalized(prefix)} `)) candidates.push(`${prefix} ${part} ${tail}`);
      }
    }
    if (prefix && !normalized(part).startsWith(`${normalized(prefix)} `)) candidates.push(`${prefix} ${part}`);
  }
  return [...new Set(candidates.flatMap((name) => [name, ...(name.endsWith("s") ? [name.slice(0, -1)] : [])]))];
}

// These are explicit spelling/naming hypotheses, never an NPC faction/hull fallback.
// Every applied rule is retained with a validation TODO on the selected identity.
const WIKI_NAME_CORRECTIONS = [
  [/\bamarr navy\b/gi, "Imperial Navy"], [/\bgallente navy\b/gi, "Federation Navy"],
  [/\binfanty\b/gi, "Infantry"], [/\bcorelie\b/gi, "Coreli"], [/\bcorelli\b/gi, "Coreli"],
  [/\bcorelor\b/gi, "Corelior"], [/\bplantoon\b/gi, "Platoon"], [/\bopitoon\b/gi, "Option"],
  [/\binfestor\b/gi, "Infester"], [/\bscavanger\b/gi, "Scavenger"], [/\bcoprii\b/gi, "Corpii"],
  [/\bpithium\b/gi, "Pithum"], [/\bpithiuum\b/gi, "Pithum"], [/\bpthior\b/gi, "Pithior"],
  [/\bnavy (delta|gamma) support (I|II) frigates?\b/gi, "Navy $1 $2 Support Frigate"],
  [/\bgistor\b/gi, "Gistior"], [/\bcentti\b/gi, "Centii"], [/\btaibo\b/gi, "Taibu"],
  [/\bshukuru\b/gi, "Shukuro"], [/\bshukuo\b/gi, "Shukuro"], [/\bmercenery\b/gi, "Mercenary"],
];

function resolveRosterName(observed, profiles) {
  const names = expandedNames(observed && observed.nameOrDescriptionText);
  const texts = [observed?.nameOrDescriptionText, observed?.rosterDescription].filter(Boolean);
  for (const text of [...texts]) {
    for (const match of text.matchAll(/\(([^()]*)\)/g)) {
      if (normalized(match[1]).includes(" ")) names.push(...expandedNames(match[1]));
    }
  }
  // Longest exact catalog phrases recover names surrounded by class/EWAR/trigger annotations.
  const literalMatches = [];
  for (const text of texts) {
    const words = normalized(text).split(" ");
    for (let start = 0; start < words.length; start++) {
      for (let end = Math.min(words.length, start + 9); end >= start + 2; end--) {
        const phrase = words.slice(start, end).join(" ");
        const decoration = [...words.slice(0, start), ...words.slice(end)].join(" ");
        if (profiles.exact.has(phrase) && /^(?:(?:\d+|x|elite|ew|commander|named|friendly|neutral|frigates?|destroyers?|cruisers?|battlecruisers?|battleships?|class|web|webifier|webbing|scram|scramble|scrambling|jam|jamming|damp|dampening|nos|neut|neuting|ewar|trigger|thermal|kinetic|em|explosive|damage|you|kill|this)\s*)*$/i.test(decoration)) {
          literalMatches.push(phrase); start = end - 1; break;
        }
      }
    }
  }
  const candidates = [...new Set([...names, ...literalMatches])];
  const exact = candidates.find((name) => profiles.exact.has(normalized(name)));
  if (exact) return { names: candidates, name: exact, profile: profiles.exact.get(normalized(exact)), corrections: [] };
  for (const original of candidates) {
    const corrections = [];
    let name = original;
    for (const [pattern, replacement] of WIKI_NAME_CORRECTIONS) {
      const next = name.replace(pattern, replacement);
      if (next !== name) corrections.push({ original: name, corrected: next, rule: String(pattern) });
      name = next;
    }
    if (corrections.length && profiles.exact.has(normalized(name))) {
      return { names: candidates, name, profile: profiles.exact.get(normalized(name)), corrections };
    }
  }
  const generic = /^(?:(?:elite|assault|heavy assault|t1|angel(?: cartel)?|blood raider|guristas?|sanshas?|serpentis|gallente|caldari|minmatar|amarr|mercenary|true sansha|dark blood) )*(?:frigates?|frigs?|destroyers?|cruisers?|battlecruisers?|battleships?|hac|mercenaries|unknown|name not reported|verify|\?+)$/i;
  const strippedName = String(observed?.nameOrDescriptionText || "").replace(/[()]/g, "")
    .replace(/[-–]*\b(?:trigger|aggro)\b\??/gi, "").trim();
  if (generic.test(strippedName) || !strippedName && hullClass(observed?.shipClassText)) {
    return { names: [], name: null, profile: null, corrections: [], unspecified: true };
  }
  return { names: candidates, name: names[0] || null, profile: null, corrections: [] };
}

function profileIndex(policy, inputs) {
  const index = new Map(), candidates = new Map();
  const profiles = policy.npcProfiles || requireStaticJsonTable("npcProfiles").profiles || [];
  for (const profile of profiles) {
    // Broad aliases such as "frigate" are pool selectors, never exact identities.
    for (const name of [profile.name, profile.shipNameTemplate]) {
      if (!name) continue;
      const key = normalized(name), existing = index.get(key);
      const choices = candidates.get(key) || [];
      if (!choices.some((row) => row.profileID === profile.profileID)) choices.push(profile);
      candidates.set(key, choices);
      // Mission/deadspace types and irregular clones can share a display name.
      // A later irregular row must not replace the ordinary mission identity.
      const irregular = (row) => /(?:^|_)irregular_entities_/.test(row.profileID || "");
      if (!existing || !irregular(profile) || irregular(existing)) index.set(key, profile);
    }
  }
  const allowed = policy.damageableTypeIDs == null ? null : new Set([...policy.damageableTypeIDs].map(Number));
  const fallbacks = profiles.filter((profile) => profile.profileID && Number.isInteger(profile.shipTypeID) && profile.shipTypeID > 0 &&
    (!allowed || allowed.has(profile.shipTypeID))).map((profile) => ({ profile,
    hull: hullClass([profile.hullClass, ...(profile.aliases || []), profile.description].join(" ")),
    faction: /mercenar/i.test([profile.name, profile.shipNameTemplate, ...(profile.aliases || [])].join(" "))
      ? "mercenary" : FACTIONS[profile.factionID] || null,
  })).filter((item) => item.hull).sort((a, b) => a.profile.profileID < b.profile.profileID ? -1 : a.profile.profileID > b.profile.profileID ? 1 : 0);
  const nativeNpcNames = new Map();
  let missingNativeNpcNames = 0;
  if (inputs?.completeTypeCatalog) for (const type of inputs.typesByID.values()) {
    if (Number(inputs.groupsByID.get(type.groupID)?.categoryID) !== 11) continue;
    const name = inputs.localizationByID.get(type.typeNameID)?.text;
    if (!name) { missingNativeNpcNames++; continue; }
    nativeNpcNames.set(normalized(name), Number(type.typeID ?? type._key));
  }
  return { exact: index, candidates, fallbacks, fallbackCache: new Map(), nativeNpcNames,
    completeNativeNpcNames: inputs?.completeTypeCatalog === true && missingNativeNpcNames === 0 };
}

function fallbackProfile(profiles, faction, hull) {
  const key = `${faction}:${hull}`;
  if (profiles.fallbackCache.has(key)) return profiles.fallbackCache.get(key);
  const hulls = ["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"];
  // Prefer faction before hull proximity. Mercenaries use name/alias identity,
  // since their native catalog factionID is commonly zero.
  let selected = null, bestScore = Infinity;
  for (const candidate of profiles.fallbacks) {
    const score = (candidate.faction === faction ? 0 : hulls.length) + Math.abs(hulls.indexOf(candidate.hull) - hulls.indexOf(hull));
    if (score < bestScore) { selected = candidate; bestScore = score; }
  }
  profiles.fallbackCache.set(key, selected);
  return selected;
}

function spread(anchor, index, count) {
  const center = anchor.positionOffset;
  if (count === 1) return { ...center };
  const angle = index * Math.PI * 2 / count;
  return { x: center.x + Math.cos(angle) * DEFAULT_SPAWN_SPREAD_METERS,
    y: center.y, z: center.z + Math.sin(angle) * DEFAULT_SPAWN_SPREAD_METERS };
}

// IR offsets are relative to the site entry object. These runtime streams add
// the room-to-entry delta themselves; keep that delta out of their offsets.
// Do not use this for site-relative mining rocks, weather or source evidence.
function roomLocalProjection(ir, roomKey, entry) {
  const room = ir.rooms.find((item) => item.roomKey === roomKey);
  if (!room) throw new Error(`Missing native room ${roomKey} for Security projection`);
  const offset = entry.positionOffset;
  return { ...entry, positionOffset: Object.fromEntries(["x", "y", "z"].map((axis, index) =>
    [axis, offset[axis] - (room.position[index] - ir.entryRoom.position[index])])) };
}

function anchorForRoom(ir, room, index = 0) {
  const anchors = ir.entityAnchors.filter((anchor) => anchor.roomKey === room.roomKey);
  if (anchors.length) return anchors[index % anchors.length];
  const object = ir.objects.find((item) => item.roomKey === room.roomKey && item.role !== "gate") || ir.entryObject;
  return { key: `client-object:${object.objectID}`, objectID: object.objectID, entityID: null,
    roomKey: room.roomKey, roomID: room.roomID, sourcePosition: clone(object.sourcePosition),
    positionOffset: { x: object.position[0], y: object.position[1], z: object.position[2] }, triggerSpawn: false };
}

function buildEncounters(ir, level, selected, factionKey, profiles, todos) {
  const unresolvedNPCs = [];
  // Entry rooms are already active when the site materializes; only later
  // pockets receive an on_room_active event from their acceleration gate.
  const initialTriggerForRoom = (roomKey) => roomKey === ir.entryRoom.roomKey ? "on_load" : "on_room_active";
  const combatRooms = ir.rooms.filter((room) => ir.entityAnchors.some((anchor) => anchor.roomKey === room.roomKey));
  const rooms = combatRooms.length ? combatRooms : ir.rooms.length > 1 ? ir.rooms.filter((room) => room.roomKey !== ir.entryRoom.roomKey) : ir.rooms;
  const groups = [];
  if (selected) {
    const pocketLabels = [...new Set(selected.facts.map((fact) => fact.context && fact.context.pocketLabel || "Unlabelled pocket"))];
    for (const row of selected.facts.flatMap(rosterRows)) {
      const fact = row.fact;
      const context = fact.context || {};
      const pocket = context.pocketLabel || "Unlabelled pocket";
      const room = rooms[pocketLabels.indexOf(pocket) % rooms.length];
      const wave = context.waveLabel || (/reinforcement|wave\s*\d/i.test(context.groupLabel || "") ? context.groupLabel : "Initial");
      const groupLabel = context.groupLabel || "";
      let group = groups.find((item) => item.pocket === pocket && item.wave === wave && item.groupLabel === groupLabel);
      if (!group) { group = { room, pocket, wave, groupLabel, rows: [] }; groups.push(group); }
      group.rows.push(row);
    }
  } else {
    for (const room of rooms) {
      const anchors = ir.entityAnchors.filter((anchor) => anchor.roomKey === room.roomKey);
      (anchors.length ? anchors : [anchorForRoom(ir, room)]).forEach((anchor) => {
        const wave = anchor.triggerSpawn ? `Deferred ${anchor.key}` : "Initial";
        let group = groups.find((item) => item.room === room && item.wave === wave);
        if (!group) { group = { room, pocket: room.roomKey, wave, rows: [], deferred: anchor.triggerSpawn === true }; groups.push(group); }
        group.rows.push({ anchor, count: FALLBACK_POLICY.countByLevel[level] });
      });
    }
  }
  const plans = [];
  const previousByRoom = new Map();
  for (const [planIndex, group] of groups.entries()) {
    const key = `security-wave:${planIndex + 1}`;
    const path = `/populationHints/encounters/${planIndex}`;
    const previous = previousByRoom.get(group.room.roomKey);
    const sameWave = previous && previous.wave === group.wave;
    const initialLabel = /initial|warp.?in|on arrival|^wave\s*1\b|^spawn\s*1\b/i.test(group.wave);
    const deferred = Boolean(previous) && (sameWave ? previous.deferred : group.deferred || !initialLabel);
    const prerequisiteKeys = deferred ? sameWave ? previous.prerequisiteKeys : previous.keys : [];
    const waveIndex = sameWave ? previous.waveIndex : previous ? previous.waveIndex + 1 : 1;
    const plan = { key, roomKey: group.room.roomKey, waveIndex,
      trigger: deferred ? "wave_cleared" : initialTriggerForRoom(group.room.roomKey),
      ...(prerequisiteKeys.length === 1 ? { prerequisiteKey: prerequisiteKeys[0] }
        : prerequisiteKeys.length > 1 ? { prerequisiteKeys: [...prerequisiteKeys] } : {}),
      amount: 0, spawnQuery: POOLS[factionKey] || factionKey,
      spawnEntries: [], sourceAnchorKeys: [], wikiContext: { pocketLabel: group.pocket, waveLabel: group.wave, groupLabel: group.groupLabel || null } };
    todo(todos, `${path}/trigger`, { trigger: plan.trigger, prerequisiteKeys }, "provisional_interpretation",
      selected ? [sourceRef(selected.report)] : [], "Validate trigger target/event. Source groups within one wave remain separate and simultaneous; a provisional clear trigger waits for every group of the previous wave. Native trigger flags do not supply their server event bindings.");
    todo(todos, `${path}/roomKey`, plan.roomKey, "provisional_interpretation", selected ? [sourceRef(selected.report)] : [],
      "Validate sequential pocket-to-native-combat-room assignment; native positions remain unchanged.");
    for (const [rowIndex, row] of group.rows.entries()) {
      const anchor = row.anchor || anchorForRoom(ir, group.room, rowIndex);
      plan.sourceAnchorKeys.push(anchor.key);
      const observed = row.fact && row.fact.observed;
      const resolved = resolveRosterName(observed, profiles);
      const names = resolved.names;
      const chosenName = resolved.name;
      const exactProfile = resolved.profile;
      const rowFaction = enemyFaction(`${chosenName || ""} ${selected && selected.lead.reportedEnemy || ""}`, ir.dungeon.factionID);
      const hull = hullClass(observed && (observed.shipClassText || observed.rosterDescription)) || FALLBACK_POLICY.hullByLevel[level];
      if (chosenName && !exactProfile) {
        unresolvedNPCs.push({ name: chosenName, alternatives: names, original: observed.nameOrDescriptionText,
          fieldPath: `${path}/rosterSelections/${rowIndex}`, sourceRefs: selected ? [sourceRef(selected.report, row.fact)] : [],
          ...(profiles.completeNativeNpcNames ? { nativeTypeNameAudit: {
            matchingTypeIDs: [...new Set(names.map((name) => profiles.nativeNpcNames.get(normalized(name))).filter(Boolean))],
            scope: "complete_target_client_entity_type_names", substitutionAllowed: false } } : {}) });
        continue;
      }
      const fallback = !exactProfile && fallbackProfile(profiles, rowFaction, hull);
      const profile = exactProfile || fallback && fallback.profile;
      const refs = selected ? [sourceRef(selected.report, row.fact)] : [{ source: "native_anchor_level_fallback" }];
      const guard = ir.guardCommands.find((command) => command.objectID === anchor.objectID)?.sourceFields;
      const behaviorOverrides = {};
      for (const [nativeField, runtimeField] of [["aggressionRange", "aggressionRangeMeters"], ["orbitRange", "orbitDistanceMeters"]]) {
        if (Number.isFinite(guard?.[nativeField]) && guard[nativeField] > 0) {
          behaviorOverrides[runtimeField] = guard[nativeField];
          todo(todos, `${path}/rosterSelections/${rowIndex}/behaviorOverrides/${runtimeField}`, guard[nativeField],
            "native_guard_value_provisional_roster_binding", [{ source: SOURCE, dungeonID: ir.dungeon.dungeonID,
              objectID: anchor.objectID, nativeField }],
            "Native positive guard range is retained. Validate this reconstructed roster row's assignment to the native guard anchor live; zero/default values keep the existing NPC profile behavior.");
        }
      }
      const aggressionFacts = (selected?.mechanicFacts || []).filter((item) =>
        ["pocketLabel", "waveLabel", "groupLabel"].every((field) => (item.context?.[field] || "") === (row.fact?.context?.[field] || "")));
      const aggressionValues = aggressionFacts.flatMap((item) => {
        const text = item.observed.shortSourceStatement || "";
        if (/\b(?:no|not)\s+(?:auto\s*)?aggro\b|\bno aggression\b/i.test(text)) return [{ item, value: false }];
        if (/\bauto[ -]?aggro\b|\baggro on (?:warp[ -]?in|arrival)\b/i.test(text)) return [{ item, value: true }];
        return [];
      });
      if (new Set(aggressionValues.map((item) => item.value)).size === 1) {
        behaviorOverrides.autoAggro = aggressionValues[0].value;
        todo(todos, `${path}/rosterSelections/${rowIndex}/behaviorOverrides/autoAggro`, behaviorOverrides.autoAggro,
          "wiki_scoped_initial_aggression", aggressionValues.map(({ item }) => sourceRef(selected.report, item)),
          "Validate initial aggression live. Only an unambiguous statement with the exact same source pocket/wave/group scope overrides the NPC profile; contradictory statements retain its default.");
      }
      const rowPath = `${path}/rosterSelections/${rowIndex}`;
      const selection = { count: row.count, countRange: observed ? [observed.countMin, observed.countMax ?? observed.countMin] : null,
        original: observed ? clone(row.originalObserved || observed) : null, selectedName: chosenName, alternatives: names,
        anchorKey: anchor.key, factionKey: rowFaction, hullClass: hull, profileID: profile && profile.profileID || null,
        ...(Object.keys(behaviorOverrides).length ? { behaviorOverrides } : {}),
        profileSelection: exactProfile ? resolved.corrections.length ? "wiki_name_correction_requires_validation" : "exact_catalog_name"
          : fallback ? "estimated_catalog_faction_hull" : "unresolved", sourceRefs: refs,
        ...(resolved.corrections.length ? { nameCorrections: resolved.corrections } : {}) };
      plan.rosterSelections ||= [];
      plan.rosterSelections.push(selection);
      if (resolved.corrections.length) todo(todos, `${rowPath}/nameCorrections`, resolved.corrections,
        "wiki_spelling_or_historical_name_inference", refs,
        "Validate each explicit spelling/historical naming correction and its selected NPC identity live. This is a named source hypothesis, not an exact original-name match or a faction/hull substitution.");
      const exactCandidates = profiles.candidates.get(normalized(chosenName));
      if (exactProfile && exactCandidates?.length > 1) todo(todos, `${rowPath}/profileID`, profile.profileID,
        "provisional_catalog_identity", [...refs, { source: "static_npcProfiles_catalog",
          candidateTypeIDs: exactCandidates.map((item) => item.shipTypeID), selectedTypeID: profile.shipTypeID }],
        "Validate duplicate NPC display-name identity. Ordinary mission/deadspace profiles take precedence over irregular clones; a display name alone does not prove the type ID.");
      todo(todos, rowPath, selection, observed ? "wiki_observation_with_provisional_selection" : "estimated", refs,
        observed ? "Validate range midpoint, first resolvable source alternative, ship identity, source enemy variant and anchor assignment; observed count is a combined row total. Wrappers, shared suffixes/prefixes and explicit plurals are parsed before exact catalog lookup."
          : "Replace estimated level-scaled NPC count/hull with observed roster; one group per native anchor, or one group in a combat room with no entity anchors.");
      if (!exactProfile) todo(todos, `${rowPath}/profileID`, profile && profile.profileID || null, fallback ? "estimated" : "unknown",
        [...refs, { source: "static_npcProfiles_catalog", selectedTypeID: profile && profile.shipTypeID || null,
          selectedFactionKey: fallback && fallback.faction || null, selectedHullClass: fallback && fallback.hull || null }],
        fallback ? `Exact NPC name unresolved; validate selected existing profile/type against requested ${rowFaction}/${hull}. Deterministic faction-first then nearest-hull fallback; selected ${fallback.faction || "unknown faction"}/${fallback.hull} is an estimate, not observed identity. Validate health against supplied damageable-type policy and live behavior.`
          : "No concrete allowed catalog fallback exists; faction/hull pool remains unresolved. Do not treat cosmetic object types as NPC identities.");
      for (let index = 0; index < row.count; index += 1) {
        plan.spawnEntries.push({ key: `${key}:${rowIndex + 1}:${index + 1}`, entityKind: "npc", role: "security_mission_hostile",
          factionKey: rowFaction, hullClass: hull, label: chosenName || `${rowFaction} ${hull}`,
          ...(anchor.entityName ? { slimName: anchor.entityName, nameID: anchor.entityNameID } : {}),
          ...(profile ? { profileID: profile.profileID, typeID: profile.shipTypeID || profile.presentationTypeID } : {}),
          ...(Object.keys(behaviorOverrides).length ? { behaviorOverrides: { ...behaviorOverrides } } : {}),
          positionOffset: spread(anchor, index, row.count), exactAnchor: projection(anchor),
          placementPolicyRef: "/defaults/spawnPlacement", evidenceClass: "provisional", sourceRefs: refs });
      }
    }
    plan.amount = plan.spawnEntries.length;
    plans.push(plan);
    previousByRoom.set(group.room.roomKey, { wave: group.wave, waveIndex, deferred, prerequisiteKeys,
      keys: sameWave ? [...previous.keys, key] : [key] });
  }
  for (const object of ir.objects.filter((item) => item.role === "sentry_gun")) {
    const trigger = initialTriggerForRoom(object.roomKey);
    let plan = plans.find((item) => item.roomKey === object.roomKey && item.trigger === trigger);
    if (!plan) { plan = { key: `security-sentries:${object.roomID}`, roomKey: object.roomKey, trigger, spawnQuery: POOLS[factionKey] || factionKey, amount: 0, spawnEntries: [], sourceAnchorKeys: [] }; plans.push(plan); }
    plan.spawnEntries.push({ ...buildSentryEntry(object), source: SOURCE });
    plan.amount = plan.spawnEntries.length;
  }
  if (unresolvedNPCs.length) {
    const first = unresolvedNPCs[0];
    const error = new Error(`Unresolved named NPC ${JSON.stringify(first.name)} from ${JSON.stringify(first.original)} at ${first.fieldPath}; ${unresolvedNPCs.length} unresolved roster row(s). Repair parsing or provide an evidenced catalog identity. Named NPC substitution is forbidden.`);
    error.unresolvedNPCs = unresolvedNPCs;
    throw error;
  }
  return plans.map((plan) => ({ ...plan,
    spawnEntries: plan.spawnEntries.map((entry) => roomLocalProjection(ir, plan.roomKey, entry)) }));
}

function metadataKey(fact) { return normalized(fact.observed && fact.observed.key).replace(/ /g, ""); }

function metadataReference(selected, fact) {
  return { ...sourceRef(selected.report, fact), reportURL: selected.report.url, candidateRank: selected.rank,
    context: clone(fact.context || {}), observed: clone(fact.observed || {}) };
}

// Only labelled metadata is eligible; currency in rosters, bounties or free prose is not reward evidence.
function metadataAmounts(text, unit) {
  if (/\b(bount(?:y|ies)|loot|to|or)\b/i.test(text)) return [];
  const amounts = [];
  const pattern = /(?:^|[^\w.,+\-])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)\s*(thousand|million|billion|[kmb])?\s*(ISK|LP)\b/gi;
  for (const match of String(text).matchAll(pattern)) {
    if (match[3].toUpperCase() !== unit) continue;
    const scale = { thousand: 1e3, k: 1e3, million: 1e6, m: 1e6, billion: 1e9, b: 1e9 }[String(match[2]).toLowerCase()] || 1;
    const value = Number(match[1].replace(/,/g, "")) * scale;
    if (Number.isFinite(value)) amounts.push(value);
  }
  // Do not interpret a range's last endpoint as a single payout.
  return /\d\s*(?:thousand|million|billion|[kmb])?\s*(?:ISK|LP)?\s*(?:-|–|\/)\s*\d|[-−]\s*\d/i.test(text) ? [] : amounts;
}

function metadataMinutes(text) {
  if (/\b(?:or|to)\b|\d\s*[-–/]\s*\d|[-−]\s*\d/i.test(text)) return [];
  const matches = [...String(text).matchAll(/(?:^|[^\w.+\-])(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b/gi)];
  const hours = matches.filter((match) => /^h/i.test(match[2]));
  const minutes = matches.filter((match) => /^m/i.test(match[2]));
  if (!matches.length || hours.length > 1 || minutes.length > 1) return [];
  return [matches.reduce((sum, match) => sum + Number(match[1]) * (/^h/i.test(match[2]) ? 60 : 1), 0)];
}

const PRIMARY_REWARD_KEYS = ["reward", "rewards", "missionreward", "missionrewards", "iskreward", "iskrewards"];
const BONUS_REWARD_KEYS = ["bonus", "bonusreward"];
const LP_REWARD_KEYS = ["lp", "loyaltypoints"];

function rewardMetadataAmounts(fact, field) {
  const key = metadataKey(fact);
  const text = String(fact.observed.value).replace(/loyalty points/gi, "LP");
  const primary = PRIMARY_REWARD_KEYS.includes(key);
  const bonus = BONUS_REWARD_KEYS.includes(key);
  if (!primary && !bonus && !(field === "baseLP" && LP_REWARD_KEYS.includes(key)) &&
      !(field === "bonusMinutes" && key === "bonustime")) return [];
  // Combined Rewards rows label the bonus in its own '+' clause or sentence.
  // Never add its currency to the ordinary reward, or pick the last ISK value.
  const clauses = primary ? text.split(/\s*\+\s*|[.;]\s*(?=Bonus\b)/i) : [text];
  const isBonus = (clause) => /\b(?:bonus|additional|if completed)\b/i.test(clause);
  let selected = clauses.filter((clause) => primary
    ? ["bonusISK", "bonusMinutes"].includes(field) === isBonus(clause) : true);
  if (field === "isk" && !primary || field === "baseLP" && bonus) return [];
  if (field === "bonusISK" && primary && /\bISK\b/i.test(text)) {
    // Some wiki tables omit ISK only on the explicitly labelled bonus clause.
    selected = selected.map((clause) => clause.replace(/^(\d{1,3}(?:,\d{3})+|\d+)\s*(?=\()/, "$1 ISK "));
  }
  return selected.flatMap((clause) => field === "bonusMinutes" ? metadataMinutes(clause)
    : metadataAmounts(clause, field === "baseLP" ? "LP" : "ISK"));
}

function rewardsAndStandings(nativeMission, level, metadataSelections, todos, tqObservations = []) {
  const defaults = LEVEL_DEFAULTS[level];
  const rewards = {};
  const metadata = metadataSelections.flatMap((selection) => selection.metadataFacts.filter((fact) =>
    [...PRIMARY_REWARD_KEYS, ...BONUS_REWARD_KEYS, ...LP_REWARD_KEYS, "bonustime", "standingloss"].includes(metadataKey(fact)))
    .map((fact) => ({ fact, selection })));
  const observations = metadata.map(({ fact, selection }) => ({ observed: clone(fact.observed), context: clone(fact.context || {}),
    sourceRefs: [metadataReference(selection, fact)] }));
  rewards.wikiReportedMetadata = observations;
  if (tqObservations.length) {
    rewards.tqReportedMetadata = clone(tqObservations);
    tqObservations.forEach((observation, index) => todo(todos, `/securityMission/rewards/tqReportedMetadata/${index}`,
      observation, "tq_capture_observation", observation.sourceRefs || [], observation.validationTODO ||
      "Validate capture identity, quantities and source context before using it as an unadjusted base."));
  }
  observations.forEach((observation, index) => todo(todos, `/securityMission/rewards/wikiReportedMetadata/${index}`, observation,
    "wiki_reported_metadata", observation.sourceRefs,
    "Retain reported text/sourceCells and report/chain context; only explicit supported units are interpreted. Resolve ambiguous quantities and missing units before replacing fallback fields."));
  const nativeFields = { isk: ["fixedIskReward", "fixedISKReward"], bonusISK: ["fixedBonusIskReward", "fixedBonusISKReward"],
    baseLP: ["fixedLpReward"], bonusMinutes: ["bonusTimeMinutes"] };
  for (const [field, keys] of Object.entries(nativeFields)) {
    const key = keys.find((name) => Object.hasOwn(nativeMission, name) && Number.isFinite(nativeMission[name]));
    const itemKey = field === "isk" ? "reward" : field === "bonusISK" ? "bonusReward" : null;
    const item = itemKey && nativeMission.missionRewards && nativeMission.missionRewards[itemKey];
    const nativeItem = item && Number.isInteger(item.rewardTypeID) && item.rewardTypeID > 0 &&
      Number.isFinite(item.rewardQuantity) && item.rewardQuantity >= 0;
    const interval = field === "bonusMinutes" && nativeMission.missionRewards && nativeMission.missionRewards.bonusTimeInterval;
    const nativeInterval = field === "bonusMinutes" && Number.isFinite(interval);
    const facts = metadata.filter(({ fact }) => PRIMARY_REWARD_KEYS.includes(metadataKey(fact)) ||
      (field === "baseLP" ? LP_REWARD_KEYS.includes(metadataKey(fact)) : field !== "isk" &&
        [...BONUS_REWARD_KEYS, ...(field === "bonusMinutes" ? ["bonustime"] : [])].includes(metadataKey(fact))));
    const candidates = metadataSelections.map((selection) => {
      const amounts = facts.filter((entry) => entry.selection === selection).flatMap(({ fact }) => rewardMetadataAmounts(fact, field));
      return { selection, unique: [...new Set(amounts)] };
    });
    const chosen = candidates.find((candidate) => candidate.unique.length === 1);
    const unique = [...new Set(candidates.flatMap((candidate) => candidate.unique))];
    const wikiValue = chosen ? chosen.unique[0] : null;
    const tq = tqObservations.find((observation) => Number.isFinite(observation.provisionalBases?.[field]) &&
      observation.provisionalBases[field] >= 0 && observation.sourceRefs?.length && observation.validationTODO &&
      (observation.observationKind !== "same_level_family_assumption" || wikiValue === null));
    rewards[field] = key ? nativeMission[key] : nativeItem ? item.rewardTypeID === 29 ? item.rewardQuantity : 0
      : nativeInterval ? interval : tq ? tq.provisionalBases[field] : wikiValue ?? defaults[field];
    if (key) continue;
    const native = nativeItem || nativeInterval;
    const tqSelected = !native && Boolean(tq);
    const wikiSelected = !native && !tq && wikiValue !== null;
    const evidence = chosen ? [...facts.filter((entry) => entry.selection === chosen.selection),
      ...facts.filter((entry) => entry.selection !== chosen.selection)] : facts;
    todo(todos, `/securityMission/rewards/${field}`, rewards[field], native ? "native_fields_provisional_mapping"
      : tqSelected ? tq.observationKind === "same_level_family_assumption" ? "same_level_family_reward_assumption"
        : tq.observationKind === "community_video" ? "community_video_display_used_as_provisional_base"
          : "tq_capture_used_as_provisional_base"
        : wikiSelected ? "wiki_display_used_as_provisional_base" : "TQ_log_projection",
    native ? [{ source: SOURCE, fieldPath: `/missionRewards/${nativeItem ? itemKey : "bonusTimeInterval"}` }]
      : tqSelected ? tq.sourceRefs : [...(wikiSelected ? [] : [LOG_REWARD_REF]), ...evidence.map(({ fact, selection }) => metadataReference(selection, fact))],
    native ? "Validate native quantity/type mapping and interval semantics against live presentation. Type 29 is ISK; authored item quantities stay items with zero currency; the current engine interprets bonusTimeInterval as minutes, including an explicit source zero retained here."
      : tqSelected ? tq.validationTODO
      : wikiSelected ? `${unique.length > 1 ? "Conflicting report quantities retained; highest-ranked usable report selected per field. " : ""}Wiki displayed amount from ${chosen.selection.report.url} used as provisional base independently of roster; validate exact mission/dungeon/variant association, skills, system security, dynamic payout adjustment and report/fetch date against live values. Combined bonus clauses may inherit the explicit primary ISK unit. This is not established unadjusted-base evidence.`
        : `${unique.length > 1 ? "Conflicting reported quantities. " : ""}Captured mission medians supply this fallback. ${rewardBaseline.getLevel(level).validationTODO}`);
  }
  rewards.nativeFixedLPFields = Object.fromEntries(["fixedLpRewardAlpha", "fixedLpRewardOmega"].filter((key) => Object.hasOwn(nativeMission, key)).map((key) => [key, nativeMission[key]]));
  rewards.nativeMissionRewards = clone(nativeMission.missionRewards ?? null);
  if (nativeMission.missionRewards) todo(todos, "/securityMission/rewards/nativeMissionRewards", nativeMission.missionRewards, "native_fields_interpretation_pending", [{ source: SOURCE }],
    "Preserve native reward/bonus item type and quantity as JSON-level values. Validate provisional type-29 ISK and engine-minute interval mapping against live presentation; missing/unknown fields are not zero.");
  rewards.fixedLPInterpretation = "Native fixed LP fields do not establish the dynamic base LP payout.";
  const calibratedStandings = standingBaseline.getCompleted(nativeMission, level, rewards.baseLP);
  const standings = { corpRaw: calibratedStandings.corpRaw, agentRaw: calibratedStandings.agentRaw, factionRaw: 0, unit: "raw_fraction", penalties: null, expectedNPCStandingLoss: null };
  standings.wikiReportedLosses = metadata.filter(({ fact }) => metadataKey(fact) === "standingloss").map(({ fact, selection }, index) => {
    const reportedValues = [...String(fact.observed.value).matchAll(/([+\-]?(?:\d+(?:\.\d+)?|\.\d+))\s*%/g)]
      .map((match) => ({ rawText: match[0], reportedPercent: Number(match[1]), rawFraction: -Math.abs(Number(match[1])) / 100 }));
    const observation = { observed: clone(fact.observed), context: clone(fact.context || {}), reportedValues,
      scope: "unresolved", sourceRefs: [metadataReference(selection, fact)] };
    todo(todos, `/securityMission/standings/wikiReportedLosses/${index}`, observation, "wiki_reported_loss_provisional_interpretation", observation.sourceRefs,
      "Validate raw percent-to-fraction/sign interpretation and live date; corporation/faction, NPC/mission event and application scope remain unresolved. Do not apply universally or recompute gains/NPC standing loss from this observation.");
    return observation;
  });
  for (const field of ["corpRaw", "agentRaw"]) {
    if (level >= 2) {
      todo(todos, `/securityMission/standings/${field}`, standings[field], "estimated", [ENGINE_REF],
        "Use the provisional level completion rate and corporation share pending matching unboosted TQ evidence.");
    } else {
      todo(todos, `/securityMission/standings/${field}`, standings[field], "TQ_log_standing_projection", [LOG_STANDING_REF],
        "Validate rounded TQ point-delta inversion, complete initial standing history, recorded Social skills and mission/context reuse. Generic gains scale captured fractions by normalized LP, not a hand-chosen per-level percentage.");
    }
  }
  todo(todos, "/securityMission/standings/factionRaw", 0, "estimated", [ENGINE_REF],
    "Faction zero is the existing ordinary-mission policy, not a direct measurement for every mission. Native extra standings and other event policies remain separate.");
  for (const field of ["penalties", "expectedNPCStandingLoss"]) todo(todos, `/securityMission/standings/${field}`, null, "unknown", [LOG_STANDING_REF], "Universal per-mission penalty/NPC loss context remains unspecified. Scoped captured declines are selected by the runtime calibration; quit/fail and NPC-kill policies stay with their existing owners.");
  return { rewards, standings };
}

function buildSecurityMissionRewardData({ missionID, nativeMission, level, research, wikiCorpus, missionName = "", rewardObservations = [] }) {
  const dungeonID = Number(nativeMission.killMission?.dungeonID);
  const todos = [];
  const { metadataSelections } = selectWiki({ missionID, dungeonID, level, research, wikiCorpus,
    missionName: missionName || research?.nativeName || "", todos });
  const tq = rewardObservations.filter((row) => row.missionID === missionID && row.dungeonID === dungeonID && row.agentLevel === level);
  const { rewards } = rewardsAndStandings(nativeMission, level, metadataSelections, todos, tq);
  return { missionID, dungeonID, agentLevel: level, rewards,
    validationTODOs: todos.filter((row) => row.fieldPath.startsWith("/securityMission/rewards/")) };
}

function objectiveFor(nativeMission, encounters, todos, unsupported) {
  const objective = clone(nativeMission.killMission || {});
  const quantity = objective.objectiveQuantity;
  const typeID = objective.objectiveTypeID;
  const bothOmitted = !Object.hasOwn(objective, "objectiveQuantity") && !Object.hasOwn(objective, "objectiveTypeID");
  if (bothOmitted || quantity === 0 && !(Number(typeID) > 0)) {
    todo(todos, "/populationHints/completion", "destroy_all_encounters", "provisional_interpretation", [],
      `${bothOmitted ? "Both native goal fields omitted" : "Zero native item quantity"} does not prove a kill trigger; validate provisional destroy-all completion against native briefing and live objective. Raw native goal identity remains unchanged; no item is invented.`);
    return { objectiveMode: "destroy_all_encounters", completeObjectiveOnEncounterClear: true, evidenceClass: "provisional" };
  }
  if (Number.isInteger(quantity) && quantity > 0 && Number.isInteger(typeID) && typeID > 0) {
    const entries = encounters.flatMap((plan) => plan.spawnEntries.map((entry) => ({ entry, plan })));
    const carriers = entries.filter(({ entry }) => entry.entityKind === "npc" && entry.role === "security_mission_hostile" &&
      entry.profileID && Number.isInteger(entry.typeID) && entry.typeID > 0);
    const carrier = carriers[carriers.length - 1];
    if (!carrier) {
      unsupported.push({ kind: "security_mission_fetch_acquisition", objectiveTypeID: typeID, objectiveQuantity: quantity,
        detail: "No concrete existing NPC profile/type is available for an executable provisional fetch trigger. No empty or encounter-clear trigger substituted." });
      todo(todos, "/securityMission/objective/acquisition", null, "unknown", [], "Resolve a concrete spawnable NPC profile before binding native cargo; preserve unsupported acquisition and require physical hand-in. Never complete fetch on encounter kills alone.");
      return { objectiveMode: "dungeon_fetch", completeObjectiveOnEncounterClear: false, cargo: { typeID, quantity }, acquisition: null, requiresMechanics: ["security-mission-fetch-acquisition"] };
    }
    const identify = ({ entry, plan }) => ({ key: entry.key, roomKey: plan.roomKey, encounterKey: plan.key,
      profileID: entry.profileID || null, typeID: entry.typeID });
    const acquisition = { objectiveTypeID: typeID, objectiveQuantity: quantity, mechanic: "container_on_trigger_kill",
      triggerEntity: { typeID: carrier.entry.typeID }, triggerRule: "first_destroyed_npc_of_type_in_instance",
      selectedEntry: identify(carrier), matchingEntries: entries.filter(({ entry }) => entry.typeID === carrier.entry.typeID).map(identify) };
    const refs = [...carrier.entry.sourceRefs, { source: "existing_engine_fetch_contract",
      fieldPath: "server/src/services/dungeon/dungeonUniverseSiteService.js:maybeGrantFetchObjectiveItems" }];
    for (const field of ["objectiveTypeID", "objectiveQuantity"]) todo(todos, `/populationHints/fetchObjective/${field}`, acquisition[field],
      "native_cargo_with_provisional_acquisition", [{ source: SOURCE, fieldPath: `/killMission/${field}` }],
      "Native cargo identity/count retained exactly; validate mission-specific item identity and acquisition evidence without replacing native fields. Physical loot and cargo hand-in are required.");
    todo(todos, "/populationHints/fetchObjective/mechanic", acquisition.mechanic, "provisional_interpretation", refs,
      "Validate provisional real container drop mechanic; existing owner arms once per instance and materializes physical cargo to loot. Encounter clear alone never completes fetch cargo hand-in.");
    todo(todos, "/populationHints/fetchObjective/triggerEntity", acquisition.triggerEntity, "estimated", refs,
      "Validate provisional carrier type: FIRST destroyed NPC of this type in the mission instance triggers the container, including earlier same-type entries. Key/room/wave are authoring evidence only, not runtime restrictions; no unique last-row kill is claimed.");
    for (const field of ["triggerRule", "selectedEntry", "matchingEntries"]) todo(todos, `/securityMission/objective/acquisition/${field}`, acquisition[field],
      "provisional_interpretation", refs,
      "Validate selected carrier profile/type, authoring key/room/wave and all alternative matching entries. First destroyed matching type in this instance triggers one container; selected key and room/wave do not restrict the existing runtime matcher.");
    todo(todos, "/securityMission/objective/acquisition", acquisition, "provisional_interpretation", refs,
      "Validate deterministic last concrete normal NPC selection, selected room/wave, every matching entry and first-matching-type rule against native drop evidence. Matching earlier entries may trigger the one-shot container; selected key is not propagated to live NPCs. Native item hand-in remains mandatory.");
    return { objectiveMode: "dungeon_fetch", completeObjectiveOnEncounterClear: false, cargo: { typeID, quantity }, acquisition };
  }
  unsupported.push({ kind: "invalid_native_item_objective", objective, detail: "Item type/quantity do not form a coherent fetch objective." });
  todo(todos, "/securityMission/objective", objective, "unknown", [], "Resolve native objective type/quantity mismatch; no automatic completion contract is selected.");
  return { objectiveMode: "unsupported_native_objective", completeObjectiveOnEncounterClear: false };
}

function researchedGroupCompletion(selected, encounters, todos) {
  if (!selected) return null;
  const keys = new Set(), refs = [];
  for (const fact of selected.mechanicFacts || []) {
    const text = fact.observed.shortSourceStatement || "";
    const blitz = /^blitz\b/i.test(text) || (fact.context?.headingPath || []).some((label) => /\bblitz\b/i.test(label));
    if (!blitz) continue;
    const match = text.match(/\b(?:kill|destroy|eliminate)\s+(?:only\s+)?groups?\s+(\d+(?:\s*(?:,|and|&)\s*\d+)*)/i);
    if (!match) continue;
    const numbers = [...match[1].matchAll(/\d+/g)].map((number) => Number(number[0]));
    const pocket = fact.context?.pocketLabel;
    const matching = encounters.filter((plan) => (!pocket || plan.wikiContext?.pocketLabel === pocket) &&
      numbers.includes(Number(/\bgroup\s*(\d+)/i.exec(plan.wikiContext?.groupLabel || "")?.[1])));
    if (!matching.length || numbers.some((number) => !matching.some((plan) =>
      Number(/\bgroup\s*(\d+)/i.exec(plan.wikiContext?.groupLabel || "")?.[1]) === number))) continue;
    if (!pocket && new Set(matching.map((plan) => plan.roomKey)).size > 1) continue;
    matching.forEach((plan) => keys.add(plan.key)); refs.push(sourceRef(selected.report, fact));
  }
  if (!keys.size) return null;
  const completion = { objectiveMode: "destroy_selected_encounters", mode: "encounter_groups_cleared",
    encounterKeys: [...keys], completeOnEncounterClear: true, completeObjectiveOnEncounterClear: true,
    evidenceClass: "wiki_group_completion_requires_validation" };
  todo(todos, "/populationHints/completion", completion, "wiki_group_completion_requires_validation", refs,
    "Validate selected-group blitz completion live. Only explicitly named groups in this roster's own scoped report are used; other reports may disagree. Native item objectives are never replaced, and source group-to-native-room assignment remains provisional.");
  return completion;
}

function buildClientDungeonContent(rawDungeon, ir, dungeonID, clientBuild = CLIENT_BUILD) {
  return { source: `client_static_${clientBuild}`, clientBuild, dungeonID, rawDungeonRecord: clone(rawDungeon),
    entryObject: projection(ir.entryObject, clientBuild), rooms: projection(ir.rooms, clientBuild), objects: projection(ir.objects, clientBuild),
    connections: clone(rawDungeon.connections || []), objectives: clone(ir.objectives), environmentTemplates: clone(ir.environmentTemplates),
    entityAnchors: projection(ir.entityAnchors, clientBuild), guardCommands: clone(ir.guardCommands), triggers: clone(ir.triggers), unsupportedSemantics: clone(ir.unsupportedSemantics) };
}

// Only these inspected Recon aliases have a researched no-combat arrival goal.
// Zero cargo or an empty native roster alone never selects this contract.
const RECON_ARRIVAL_TUPLES = Object.freeze({
  3042: [2011, 14194, 14193, 596887, 2], 3054: [2011, 14194, 14193, 596887, 2],
  3049: [2019, 18860, 18859, 836520, 4], 3055: [2019, 18860, 18859, 836520, 4],
});
function reconArrival(missionID, dungeonID, rawDungeon, nativeFactionID, todos) {
  const match = RECON_ARRIVAL_TUPLES[Number(missionID)];
  if (!match || dungeonID !== match[0]) return null;
  const [, targetRoomID, cloudRoomID, cloudObjectID, level] = match;
  const target = rawDungeon.rooms && rawDungeon.rooms[targetRoomID];
  const cloudRoom = rawDungeon.rooms && rawDungeon.rooms[cloudRoomID];
  const cloudEntry = cloudRoom && Object.entries(cloudRoom.objects || {}).find(([, object]) =>
    Number(object.objectID) === cloudObjectID && Number(object.roomID) === cloudRoomID && Number(object.typeID) === 19753);
  const cloud = cloudEntry && cloudEntry[1];
  if (!target || Object.hasOwn(target, "roomID") && Number(target.roomID) !== targetRoomID || !cloud || Number(rawDungeon.difficulty) !== level) throw new Error(`Recon ${missionID} native room/cloud tuple changed`);
  const sourceRefs = [{ sourceURL: `https://wiki.eveuniversity.org/Recon_(3_of_3)_(Level_${level})`,
    source: "wiki_researched_provisional", missionID: Number(missionID), dungeonID, cloudRoomID, cloudObjectID, cloudTypeID: 19753 }];
  const objective = { version: 1, kind: "reach_room", roomKey: `room:${targetRoomID}`, requireMissionOwner: true,
    validationTODORef: `/securityMission/validationTODOs/${todos.length}` };
  todo(todos, "/populationHints/reachRoomObjective", objective, "wiki_researched_provisional", sourceRefs,
    "Validate owner-only arrival in the native final room as the mission goal against the cited Recon walkthrough and live objective. Native killMission is retained verbatim; encounter clear never completes this mission.");
  todo(todos, "/populationHints/encounters", [], "wiki_researched_provisional", sourceRefs,
    "Validate the no-NPC Recon roster against the cited walkthrough. Bypass estimated native-anchor enemies only for this exact inspected mission/dungeon/cloud/target tuple.");
  todo(todos, "/securityMission/agentFactionID", nativeFactionID ?? null, "unknown", sourceRefs,
    "Validate native faction restrictions for this Recon alias independently of the empty roster; no faction eligibility is inferred from the walkthrough.");
  todo(todos, `/clientDungeonContent/rawDungeonRecord/rooms/${cloudRoomID}/objects/${cloudEntry[0]}`, cloud,
    "provisional_interpretation", sourceRefs,
    "Validate poison-cloud schedule and damage through existing hazard owners. Raw native weather identity is retained; the room-arrival objective does not claim hazard parity.");
  return objective;
}

function reconHazard(missionID) {
  const [dungeonID, , roomID, sourceObjectID, level] = RECON_ARRIVAL_TUPLES[Number(missionID)];
  const wiki = `https://wiki.eveuniversity.org/Recon_(3_of_3)_(Level_${level})`;
  const seconds = level === 4 ? [15, 20, 40, 60, 80, 110, 130, 150, 170, 190, 240]
    : [5, 10, 30, 50, 70, 100, 120, 140, 160, 180, 210];
  const vectors = level === 4 ? [2000, 2200, 2400, 2600, 2800, 3000, 3200, 3400, 3600, 3800, 8000].map((total) => Array(4).fill(total / 4))
    : [[50, 30, 30, 50], [70, 40, 40, 70], [90, 60, 60, 90], [80, 100, 80, 100], [120, 120, 90, 90],
      [130, 100, 100, 130], [140, 140, 140, 140], [160, 160, 160, 160], [180, 180, 180, 180],
      [200, 400, 300, 400], [1100, 1200, 900, 1200]];
  const sourceRefs = level === 2 ? ["https://eve-survival.org/?wakka=Recon2", wiki] : [wiki];
  const hazard = { version: 1, key: "recon3-toxic", kind: "recon-toxic-cloud", missionID: Number(missionID), level, dungeonID,
    roomID, roomKey: `room:${roomID}`, sourceObjectID, sourceTypeID: 19753,
    pulses: seconds.map((second, index) => ({ id: `wave-${index + 1}`, offsetMs: second * 1000,
      rawDamage: Object.fromEntries(["em", "thermal", "kinetic", "explosive"].map((type, component) => [type, vectors[index][component]])) })),
    triggerPolicy: "first-qualified-pilot", targetPolicy: "active-authorized-piloted-ship",
    rangePolicy: "tracked-room-and-source-grid", resetPolicy: "instance-once",
    latePolicy: "latest-due-one-per-tick-skip-older", restartPolicy: "skip-overdue",
    evidenceClass: "provisional_wiki", sourceRefs, validationTODOs: [] };
  const base = "/populationHints/securityMissionHazards/0";
  const refs = sourceRefs.map((sourceURL) => ({ sourceURL }));
  for (const field of ["triggerPolicy", "targetPolicy", "rangePolicy", "resetPolicy", "latePolicy", "restartPolicy"]) {
    todo(hazard.validationTODOs, `${base}/${field}`, hazard[field], "provisional_interpretation", refs,
      "Validate this mission-specific poison policy live: authorized piloted targets, source grid/room, first activation, one instance schedule, delayed ticks and restart behavior are provisional.");
  }
  hazard.pulses.forEach((pulse, index) => {
    todo(hazard.validationTODOs, `${base}/pulses/${index}/offsetMs`, pulse.offsetMs, "provisional_wiki", refs,
      level === 2 ? "Validate every offset live. EVE-Survival table offsets 0,5,25,45,65,95,115,135,155,175,205 seconds start at first damage; a provisional first delay of 5 seconds is ADDED here. This differs from the EVE University approximate summary."
        : "Validate each cited level-4 wave delay live, including the first 15-second delay and final 240-second pulse; the source schedule is provisional.");
    for (const [type, value] of Object.entries(pulse.rawDamage)) todo(hazard.validationTODOs,
      `${base}/pulses/${index}/rawDamage/${type}`, value, "provisional_wiki", refs,
      level === 4 ? "Validate damage type and raw amount live. The cited total is provisionally split equally over EM, thermal, kinetic and explosive; equal components are an estimate."
        : "Validate EVE-Survival damage type, table column interpretation and raw amount live; all four components are provisional and may differ from the University summary.");
  });
  return hazard;
}

function isCargoDeliveryWarehouseMission(missionID, dungeonID) {
  return Number(missionID) === 2965 && Number(dungeonID) === 1986;
}

// The owner-reported warehouse contract replaces the generic initial-spawn and
// last-NPC cargo guesses. Native geometry and the provisional roster stay intact.
function applyCargoDeliveryWarehouseContract(template) {
  const mission = template.securityMission;
  if (!isCargoDeliveryWarehouseMission(mission?.missionID, template.sourceDungeonID)) return template;
  const goal = mission.nativeMission?.killMission;
  const native = template.clientDungeonContent?.rawDungeonRecord?.rooms?.[13730]?.objects?.[577215];
  const hints = template.populationHints;
  const warehouse = hints?.environmentProps?.find((row) => row.dunObjectID === 577215);
  const first = hints?.encounters?.[0];
  if (template.templateID !== "security-mission:2965" || goal?.dungeonID !== 1986 ||
      goal.objectiveTypeID !== 2732 || goal.objectiveQuantity !== 1 ||
      native?.typeID !== 26977 || native.objectNameID !== 176675 ||
      Number(native.guardCommand?.objectTriggerSpawn) === 1 ||
      warehouse?.typeID !== 26977 || warehouse.roomKey !== "room:13730" ||
      first?.roomKey !== warehouse.roomKey || !["on_load", "proximity"].includes(first.trigger) ||
      !first.spawnEntries?.length) {
    throw new Error("Cargo Delivery warehouse native identity or first encounter changed");
  }
  const approach = { trigger: "proximity", proximityTargetKey: "fetch_objective", proximityRangeMeters: 2500 };
  Object.assign(first, approach);
  if (hints.encounter?.key === first.key) Object.assign(hints.encounter, approach);
  const acquisition = { objectiveTypeID: 2732, objectiveQuantity: 1, mechanic: "container_at_object",
    triggerEntity: { typeID: 26977, nameID: 176675, dunObjectID: 577215,
      label: "Cargo Warehouse - Crates of Silicate Glass" } };
  hints.fetchObjective = clone(acquisition);
  hints.completion = { ...hints.completion, acquisition: clone(acquisition) };
  mission.objective = { ...mission.objective, acquisition: clone(acquisition) };
  if (!template.requiresMechanics.includes("dungeon-fetch-object-container-v1")) {
    template.requiresMechanics.push("dungeon-fetch-object-container-v1");
  }
  const triggerPath = "/populationHints/encounters/0/trigger";
  mission.validationTODOs = mission.validationTODOs.filter((row) =>
    ![triggerPath, "/populationHints/encounters/0/proximityTargetKey", "/populationHints/encounters/0/proximityRangeMeters"].includes(row.fieldPath) &&
    row.fieldPath !== "/populationHints/completion" &&
    !row.fieldPath.startsWith("/securityMission/objective/acquisition") &&
    !row.fieldPath.startsWith("/populationHints/fetchObjective"));
  const refs = [{ source: "owner_reported_cargo_delivery_warehouse_correction", missionID: 2965,
    dungeonID: 1986, relatedObservedMissionID: 2964 },
  { source: SOURCE, dungeonID: 1986, roomID: 13730, objectID: 577215 }];
  for (const [field, value] of Object.entries(approach)) {
    todo(mission.validationTODOs, `/populationHints/encounters/0/${field}`, value, "owner_reported_contract_provisional_range", refs,
      "Validate first-wave arrival live. The authored 2500m approach trigger substitutes for opening the warehouse because the runtime has no container-open event. The provisional roster and later-wave triggers are unchanged; this is not a new TQ capture.");
  }
  for (const fieldPath of ["/populationHints/fetchObjective", "/securityMission/objective/acquisition"]) {
    todo(mission.validationTODOs, fieldPath, acquisition, "owner_reported_contract_native_object_binding", refs,
      "Validate manual warehouse pickup live. The existing warehouse remains beside a generic physical Cargo Container holding the exact native item; the pilot must loot it and hand it in. This authored correction replaces the provisional NPC-carrier guess and does not establish complete roster parity.");
  }
  return template;
}

function buildSecurityMissionTemplate({ missionID, nativeMission, inputs, nativeLocalization, research, wikiCorpus, policy = {}, ir: suppliedIR, profiles: suppliedProfiles }) {
  const dungeonID = Number(nativeMission.killMission.dungeonID);
  const rawDungeon = get(inputs.dungeonsByID, dungeonID);
  const ir = suppliedIR || compileDungeonIR(rawDungeon, inputs);
  const dungeonDifficulty = Number(rawDungeon.difficulty);
  if (!LEVEL_DEFAULTS[dungeonDifficulty]) throw new Error(`Security mission ${missionID} has unsupported native dungeon difficulty ${rawDungeon.difficulty}`);
  const anomic = isAnomicMission(missionID);
  const level = anomic ? ANOMIC_AGENT_LEVEL : dungeonDifficulty;
  const todos = [];
  const name = localized(nativeLocalization, nativeMission.nameID, inputs);
  const profiles = suppliedProfiles || profileIndex(policy, inputs);
  const { rosterSelection: selected, metadataSelections } = selectWiki({ missionID: Number(missionID), dungeonID, level, research, wikiCorpus, missionName: name || research && research.nativeName || "", todos, profiles });
  const factionKey = enemyFaction(selected && selected.lead.reportedEnemy, rawDungeon.factionID);
  todo(todos, "/factionKey", factionKey, "provisional_interpretation", selected ? [sourceRef(selected.report)] : [], "Validate enemy faction; native mission.factionID restricts agents and is never used as the enemy. Native dungeon faction may be an ORE/other placeholder; wiki choice is provisional.");
  if (anomic) {
    todos.push(anomicAgentLevelEvidence());
  } else {
    todo(todos, "/missionLevel", level, "provisional_interpretation", [], "Native dungeon difficulty is a provisional agent-level proxy; validate actual eligibility separately.");
  }
  const unsupported = clone(ir.unsupportedSemantics || []);
  const reachRoomObjective = reconArrival(missionID, dungeonID, rawDungeon, nativeMission.factionID, todos);
  const onslaught = buildOnslaught(missionID, dungeonID, ir, profiles,
    (...args) => todo(todos, ...args));
  const encounters = onslaught ? onslaught.encounters.map((plan) => ({ ...plan,
    spawnEntries: plan.spawnEntries.map((entry) => roomLocalProjection(ir, plan.roomKey, entry)) }))
    : reachRoomObjective || anomic ? [] : buildEncounters(ir, dungeonDifficulty, selected, factionKey, profiles, todos);
  let completion = onslaught ? onslaught.completion : reachRoomObjective ? { objectiveMode: "reach_room", completeObjectiveOnEncounterClear: false,
    completeOnEncounterClear: false, roomKey: reachRoomObjective.roomKey,
    requiresMechanics: ["security-mission-room-arrival-objective-v1", "security-mission-recon-hazards-v1"] } : objectiveFor(nativeMission, encounters, todos, unsupported);
  if (completion.objectiveMode === "destroy_all_encounters") completion = researchedGroupCompletion(selected, encounters, todos) || completion;
  if (reachRoomObjective) unsupported.push({ kind: "recon_poison_cloud", requiredCapabilities: ["security-mission-recon-hazards-v1"],
    detail: "Provisional poison pulses require the separate Recon scheduler through existing hazard/damage/death owners; shared hazard hardening remains backlog." });
  const environmentProps = ir.objects.filter((object) => ["environment", "structure"].includes(object.role))
    .filter((object) => !onslaught || !onslaught.excludedProps.has(object.objectID) && !object.objectTriggerSpawn)
    .map((object) => roomLocalProjection(ir, object.roomKey, { ...buildEnvironmentProp(object), source: SOURCE,
      ...(object.objectName || object.localName ? { label: object.objectName || object.localName, suppressSlimName: false } : {}),
      ...(object.objectNameID ? { dunObjectNameID: object.objectNameID, nameID: object.objectNameID } : {}) }));
  const previousTODOCount = todos.length;
  const contractSource = selected || metadataSelections.find((item) => item.metadataFacts.length || item.mechanicFacts.length);
  const researchContract = !onslaught && !reachRoomObjective && !isCargoDeliveryWarehouseMission(missionID, dungeonID) ? researchedMissionContract({ ir, nativeMission, selected: contractSource, inputs,
    completion, encounterIndex: encounters.length, project: roomLocalProjection, reference: (fact) => [sourceRef(contractSource.report, fact)],
    todo: (...args) => todo(todos, ...args) }) : null;
  if (researchContract) {
    completion = researchContract.completion;
    const index = environmentProps.findIndex((object) => object.dunObjectID === researchContract.objectID);
    if (index >= 0) environmentProps.splice(index, 1);
    if (researchContract.encounter) encounters.push(researchContract.encounter);
    const obsolete = (entry) => entry.fieldPath === "/populationHints/completion" ||
      entry.fieldPath.startsWith("/securityMission/objective/acquisition") ||
      /^\/populationHints\/fetchObjective\/(?:mechanic|triggerEntity)$/.test(entry.fieldPath);
    const kept = todos.filter((entry, index) => index >= previousTODOCount || !obsolete(entry));
    todos.splice(0, todos.length, ...kept);
    if (completion.acquisition) todo(todos, "/populationHints/fetchObjective", completion.acquisition,
      "wiki_acquisition_native_object_binding", researchContract.sourceRefs,
      "Validate the sourced object/acquisition event live; this replaces the unsourced last-NPC carrier guess while preserving the native cargo type/count.");
    for (let index = unsupported.length - 1; index >= 0; index--) {
      if (unsupported[index].kind === "security_mission_fetch_acquisition") unsupported.splice(index, 1);
    }
  }
  const miningRocks = ir.objects.filter((object) => object.role === "mining_rock").map((object) => ({ ...buildMiningRock(object), source: SOURCE }));
  const conditionalObjects = environmentProps.filter((object) => object.objectTriggerSpawn === true);
  const nativeObjectLifecycle = conditionalObjects.length ? { version: 1,
    unresolvedActivationObjectIDs: conditionalObjects.map((object) => object.dunObjectID) } : null;
  for (const object of conditionalObjects) todo(todos,
    `/populationHints/environmentProps/${environmentProps.indexOf(object)}/objectTriggerSpawn`, true,
    "native_flag_missing_server_event_binding", [{ source: SOURCE, dungeonID, objectID: object.dunObjectID }],
    "Native conditional object is not unconditional initial scenery. Resolve its activation/replacement event from research or captures; the client Boolean alone does not identify the event. Preserve the object and stable native identity for explicit activation.");
  miningRocks.forEach((rock, index) => { if (rock.quantityProvenance !== "exact_dunRadius") todo(todos, `/populationHints/miningRocks/${index}/quantity`, rock.quantity, "estimated", [], "Validate non-native minimum asteroid quantity inherited from the existing content helper."); });
  const gates = projection(ir.gates).map((gate) => roomLocalProjection(ir, gate.roomKey, gate));
  gates.forEach((gate, index) => {
    todo(todos, `/siteSceneProfile/gateProfiles/${index}/destinationRoomKey`, gate.destinationRoomKey, "provisional_interpretation", [], `Validate gate destination; current policy is ${gate.destinationInference}, not a native connection.`);
    todo(todos, `/siteSceneProfile/gateProfiles/${index}/initialState`, gate.initialState, "provisional_interpretation", [], "Validate initial lock and unlock events; use existing gate owner after mechanics support.");
  });
  const tq = (policy.rewardObservations || []).filter((row) => row.missionID === Number(missionID) &&
    row.dungeonID === dungeonID && row.agentLevel === level);
  const { rewards, standings } = rewardsAndStandings(nativeMission, level, metadataSelections, todos, tq);
  const required = ["dungeon.templates.security-mission", "pack-security-mission-alias-support", "security-mission-admission-bindings"];
  if (encounters.some((plan) => plan.prerequisiteKeys?.length > 1)) required.push("security-mission-group-prerequisites-v1");
  if (nativeObjectLifecycle) required.push("security-mission-native-object-lifecycle-v1");
  if (encounters.some((plan) => plan.spawnEntries.some((entry) => entry.behaviorOverrides))) required.push("security-mission-native-npc-behavior-v1");
  if (completion.requiresMechanics) required.push(...completion.requiresMechanics);
  unsupported.push({ kind: "mission_alias_install_and_offer_binding", requiredCapabilities: required, detail: "Pack owner must allow validated shared-dungeon mission aliases, exclude aliases from primary dungeon index, and bind install to mission offers before admission." });
  todo(todos, "/securityMission/defaultPolicyRefs", ["/defaults/spawnPlacement", "/defaults/engineBehavior", "/defaults/crossBuild"], "estimated_and_provisional", [], "Shared policies apply to every generated encounter entry; validate placement, health/AI/aggro and cross-build type/group interpretation.");
  const rooms = projection(ir.rooms.map(({ objects: _objects, ...room }) => room));
  const template = {
    templateID: `security-mission:${missionID}`, source: SOURCE, sourceDungeonID: dungeonID,
    siteFamily: "combat", siteKind: "signature", siteOrigin: "client_dungeon", missionLevel: level,
    resolvedName: name, description: ir.description, factionID: rawDungeon.factionID ?? null, factionKey,
    entryRoomKey: ir.entryRoom.roomKey, rooms, connections: clone(rawDungeon.connections || []),
    requiresMechanics: required, unsupportedMechanics: unsupported,
    securityMission: { missionID: Number(missionID), dungeonID, agentLevel: level,
      agentFactionID: nativeMission.factionID ?? null, evidenceClass: "provisional", nativeMission: clone(nativeMission),
      localizedName: name, localizedBriefings: localizedBriefings(nativeMission, nativeLocalization, inputs),
      objective: { native: clone(nativeMission.killMission), ...completion }, rewards, standings,
      wikiSelection: selected ? { url: selected.report.url, lead: clone(selected.lead), sourceRefs: [sourceRef(selected.report)] } : null,
      defaultPolicyRefs: ["/defaults/spawnPlacement", "/defaults/engineBehavior", "/defaults/crossBuild"], validationTODOs: todos },
    populationHints: { source: SOURCE, exactClientContent: true, geometryAuthority: "exact_client_extract", populationAuthority: selected ? "provisional_wiki_selection" : "estimated_native_anchor_fallback",
      environmentProps, miningRocks, controllers: projection(ir.objects.filter((object) => object.role === "controller")),
      ...(nativeObjectLifecycle ? { nativeObjectLifecycle } : {}),
      ...(researchContract?.containers ? { containers: researchContract.containers } : {}),
      weatherObjects: projection(ir.objects.filter((object) => object.role === "weather")),
      entityAnchors: projection(ir.entityAnchors), guardCommands: clone(ir.guardCommands), triggers: clone(ir.triggers),
      sentryGuns: ir.objects.filter((object) => object.role === "sentry_gun")
        .map((object) => roomLocalProjection(ir, object.roomKey, buildSentryEntry(object))),
      encounter: encounters[0] || null, encounters, completion,
      ...(onslaught ? { containers: onslaught.containers.map((entry) => roomLocalProjection(ir, entry.roomKey, entry)),
        rescueObjective: onslaught.rescueObjective, arrivalPopup: onslaught.arrivalPopup, exactClientContent: true } : {}),
      ...(reachRoomObjective ? { reachRoomObjective, securityMissionHazards: [reconHazard(missionID)] } : {}),
      ...(completion.acquisition ? { fetchObjective: { objectiveTypeID: completion.acquisition.objectiveTypeID,
        objectiveQuantity: completion.acquisition.objectiveQuantity, mechanic: completion.acquisition.mechanic,
        triggerEntity: clone(completion.acquisition.triggerEntity) } } : {}),
      exactContentCaps: { environmentProps: environmentProps.length, miningRocks: miningRocks.length,
        encounterNpcs: Math.max(0, ...encounters.map((plan) => plan.amount)),
        encounterNpcsByPlan: Object.fromEntries(encounters.map((plan) => [plan.key, plan.amount])), gates: gates.length } },
    siteSceneProfile: { source: SOURCE, roomProfiles: rooms, gateProfiles: gates },
    clientDungeonContent: buildClientDungeonContent(rawDungeon, ir, dungeonID),
  };
  return anomic ? applyAnomicMissionEncounters(template, policy.npcProfiles) : applyCargoDeliveryWarehouseContract(template);
}

function compileSecurityMissionContent({ missionsByID, inputs, nativeLocalization, researchMap, wikiCorpus, policy = {}, sourceEvidence = {} }) {
  const retained = new Set([...(productionPolicy.goldenSecurityMissions || []).map((item) => item.missionID),
    ...(productionPolicy.goldenMissionChains || []).flatMap((item) => item.missionIDs || []), ...(policy.retainedMissionIDs || [])].map(Number));
  const researchByID = new Map((Array.isArray(researchMap) ? researchMap : researchMap && researchMap.missions || values(researchMap)).map((item) => [Number(item.missionID), item]));
  const templatesByID = {};
  const missionInventory = [];
  const counts = { basicKillMissions: 0, generatedTemplates: 0, retainedObserved: 0, excludedNonProduction: 0, missingNativeDungeon: 0, outsideLevelRange: 0, compilationFailures: 0 };
  const irByDungeon = new Map();
  const profiles = profileIndex(policy, inputs);
  for (const [id, nativeMission] of entries(missionsByID).sort(([a], [b]) => Number(a) - Number(b))) {
    if (nativeMission.contentTemplate !== "agent.missionTemplatizedContent_BasicKillMission") continue;
    counts.basicKillMissions += 1;
    const missionID = Number(id), dungeonID = Number(nativeMission.killMission && nativeMission.killMission.dungeonID) || null;
    const inventory = { missionID, dungeonID, status: null, validationTODOs: [] };
    missionInventory.push(inventory);
    if (retained.has(missionID)) { inventory.status = "retained_observed"; counts.retainedObserved += 1; continue; }
    if (Object.hasOwn(NONPRODUCTION_MISSIONS, missionID)) {
      inventory.status = "excluded_nonproduction"; counts.excludedNonProduction += 1;
      inventory.exclusion = clone(NONPRODUCTION_MISSIONS[missionID]);
      inventory.nativeMission = clone(nativeMission);
      inventory.localizedName = localized(nativeLocalization, nativeMission.nameID, inputs);
      todo(inventory.validationTODOs, `/missionsByID/${id}`, inventory.exclusion, "explicit_nonproduction_inventory_policy",
        [{ source: SOURCE, missionID, dungeonID, nameID: nativeMission.nameID }],
        "Retain native QA record in inventory only under the explicit mission-17192 policy; verify original localized QA name and absence from canonical production gameplay catalog. No title regex excludes other missions.");
      continue;
    }
    const dungeon = dungeonID && get(inputs.dungeonsByID, dungeonID);
    if (!dungeon) {
      inventory.status = "missing_native_dungeon"; counts.missingNativeDungeon += 1;
      inventory.nativeMission = clone(nativeMission);
      inventory.localizedName = localized(nativeLocalization, nativeMission.nameID, inputs);
      inventory.localizedBriefings = localizedBriefings(nativeMission, nativeLocalization, inputs);
      const investigated = sameNativeRecord(nativeMission, INVESTIGATED_NATIVE_MISSIONS[missionID]);
      inventory.sourceRefs = investigated
        ? [...investigatedSourceRefs("missions", `/${missionID}`), ...investigatedSourceRefs("localization", `/1/${nativeMission.nameID}/0`),
          ...Object.values(nativeMission.messages || {}).flatMap((messageID) => investigatedSourceRefs("localization", `/1/${messageID}/0`))]
        : [{ source: SOURCE, fieldPath: `/missionsByID/${id}` }];
      todo(inventory.validationTODOs, `/missionsByID/${id}/killMission/dungeonID`, dungeonID, "unknown", inventory.sourceRefs, "Native BasicKill mission has no resolvable dungeon. Preserve inventory entry; obtain native dungeon evidence before authoring layout.");
      todo(inventory.validationTODOs, `/missionsByID/${id}/killMission`, nativeMission.killMission ?? null, "unknown", inventory.sourceRefs,
        `Resolve objective cargo identities, amounts and completion from authoritative evidence. ${investigated && missionID === 16414 ? "Waste Not's inspected native record has objectiveQuantity zero and no item identity despite its salvage briefing; " : ""}do not infer cargo or layout from prose, adjacent localization IDs or unrelated dungeon IDs.`);
      continue;
    }
    if (!LEVEL_DEFAULTS[Number(dungeon.difficulty)]) { inventory.status = "outside_level_range"; counts.outsideLevelRange += 1; continue; }
    try {
      if (!irByDungeon.has(dungeonID)) irByDungeon.set(dungeonID, compileDungeonIR(dungeon, inputs));
      const template = buildSecurityMissionTemplate({ missionID, nativeMission, inputs, nativeLocalization,
        research: researchByID.get(missionID), wikiCorpus, policy, ir: irByDungeon.get(dungeonID), profiles });
      templatesByID[template.templateID] = template;
      inventory.status = "provisional_content_requires_mechanics"; inventory.templateID = template.templateID;
      inventory.requiresMechanics = clone(template.requiresMechanics); counts.generatedTemplates += 1;
      const coverage = investigatedOrdinaryAgentCoverage(missionID, nativeMission, dungeon, nativeLocalization, inputs);
      if (coverage) inventory.ordinaryAgentCoverage = coverage;
    } catch (error) {
      inventory.status = "native_compile_failed"; counts.compilationFailures += 1;
      inventory.unsupportedMechanics = [{ kind: "native_compile_failed", detail: error.message,
        ...(error.unresolvedNPCs ? { unresolvedNPCs: clone(error.unresolvedNPCs) } : {}) }];
      todo(inventory.validationTODOs, `/missionsByID/${id}`, null, "unknown", [], `Repair native compiler input without fabricated layout: ${error.message}`);
    }
  }
  return { templatesByID, missionInventory, counts, sourceEvidence: clone(sourceEvidence), defaults: {
    clientBuild: CLIENT_BUILD, levelDefaults: clone(LEVEL_DEFAULTS), nativeAnchorFallback: clone(FALLBACK_POLICY),
    spawnPlacement: { radiusMeters: DEFAULT_SPAWN_SPREAD_METERS, policy: "shared_500m_ring_single_at_anchor_center", evidenceClass: "estimated",
      sourceRefs: [{ source: "owner_authorized_common_offset_policy" }], validationTODO: "TODO: Validate shared 500m spread if exact spawn offsets become available. Preserve exactAnchor and native source coordinates." },
    engineBehavior: { evidenceClass: "provisional_interpretation", sourceRefs: [{ source: "existing_engine_npc_defaults" }],
      validationTODO: "TODO: Validate inherited health, AI, aggression and loadout defaults against exact mission NPC evidence; no new interpreter is provided." },
    crossBuild: { nativeBuild: CLIENT_BUILD, typeGroupBuild: sourceEvidence.typeGroupBuild ?? null, evidenceClass: "provisional_interpretation",
      sourceRefs: clone(sourceEvidence), validationTODO: "TODO: Validate source 3579973 native geometry and older 3396210 type/group classifications against the target build; old helper source tags are overridden only in derived metadata." },
    validationTODOs: [{ fieldPath: "/defaults/nativeAnchorFallback", value: clone(FALLBACK_POLICY), evidenceClass: "estimated", sourceRefs: [], validationTODO: "TODO: Replace level-scaled counts/hulls and unknown-enemy fallback with observed evidence as available." },
      { fieldPath: "/defaults/levelDefaults", value: clone(LEVEL_DEFAULTS), evidenceClass: "provisional_calibration", sourceRefs: [LOG_REWARD_REF, LOG_STANDING_REF], validationTODO: "TODO: Reward defaults are projections from captured mission medians, with no direct L3-5 observations. Standing defaults scale provisional inverse completion gains by normalized LP. Validate initial standings, skills, sample coverage and every extrapolation." }] } };
}

module.exports = { CLIENT_BUILD, DEFAULT_SPAWN_SPREAD_METERS, LEVEL_DEFAULTS, applyCargoDeliveryWarehouseContract, buildClientDungeonContent, buildSecurityMissionRewardData, buildSecurityMissionTemplate, compileSecurityMissionContent };
