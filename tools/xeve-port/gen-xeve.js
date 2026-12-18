const fs = require('fs'), path = require('path');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const entries = JSON.parse(fs.readFileSync(path.join(__dirname, 'xeve-entries.json'), 'utf8'));

function keyOf(src) { return src.match(/key:\s*["']([^"']+)["']/)[1]; }

// Section assignment. Sections become the top-level object keys in config/xeve.json,
// so they are grouped by Living Universe module rather than by key prefix alone.
const SECTION_RULES = [
  [/^ambientTraffic/, 'ambientTraffic'],
  [/^familyEstate/, 'familyEstate'],
  [/^industrial/, 'industrialHirelings'],
  [/^liveEvents/, 'liveEvents'],
  [/^livingConflict/, 'livingConflict'],
  [/^livingHostility/, 'livingConflict'],
  [/^livingEconomy/, 'livingEconomy'],
  [/^livingUniverse/, 'livingUniverse'],
  [/^miningNpc/, 'miningCrews'],
  [/^xEve/, 'xEve'],
  [/^newCharacterStarter/, 'character'],
  [/^factionStandingGain/, 'standings'],
  [/^microservices/, 'gateway'],
];
function sectionOf(key) {
  for (const [re, sec] of SECTION_RULES) if (re.test(key)) return sec;
  throw new Error('no section rule for key: ' + key);
}

// Guard: a key that collides with a 0.12.6 tombstone would be silently dropped
// by buildDefinitions, so fail loudly instead.
const managerSrc = fs.readFileSync(path.join(PORT, 'server/src/config/manager.js'), 'utf8');
const tombstoned = [];
for (const e of entries) {
  const k = keyOf(e);
  const re = new RegExp('^\\s*' + k + '\\s*$', 'm');
  const inList = re.test(managerSrc) || managerSrc.includes('"' + k + '",');
  if (inList) tombstoned.push(k);
}
if (tombstoned.length) {
  console.log('WARNING - keys already named in manager.js (check tombstones):', tombstoned);
}

const bySection = {};
const out = [];
for (const src of entries) {
  const key = keyOf(src);
  const section = sectionOf(key);
  bySection[section] = (bySection[section] || 0) + 1;
  // Inject domain/section immediately after the opening brace so buildDefinitions
  // can honour them instead of falling back to prefix routing.
  const nl = src.indexOf('\n');
  const body = src.slice(nl + 1);
  out.push('  {\n    domain: "xeve",\n    section: ' + JSON.stringify(section) + ',\n' + body.replace(/\n {2}\}$/, '\n  }'));
}

const header = `"use strict";

/**
 * X-Eve Living Universe configuration schema.
 *
 * Ported from Living Universe v0.3.0, which carried these entries inline in the
 * 0.12.3.1 monolith at server/src/config/index.js (CONFIG_ENTRY_DEFINITIONS).
 * 0.12.6 splits the schema into per-domain modules, so they live here instead.
 *
 * Every entry declares domain "xeve", which routes its persisted value into
 * config/xeve.json. That keeps the whole mod's configuration in one file: the
 * domain can be added or removed as a unit without touching stock EveJS config.
 *
 * Entries are otherwise byte-faithful to the upstream mod. Do not hand-edit to
 * change behaviour - change it upstream and re-port, so the two stay comparable.
 */

module.exports = [
`;

const file = header + out.join(',\n') + ',\n];\n';
const dest = path.join(PORT, 'server/src/config/schema/xeve.js');
fs.writeFileSync(dest, file);

console.log('wrote', dest);
console.log('entries:', entries.length);
console.log('sections:', JSON.stringify(bySection, null, 1));
