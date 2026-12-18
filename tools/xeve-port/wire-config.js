const fs = require('fs'), path = require('path');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/') + '/server/src/config';

function edit(file, label, oldText, newText) {
  const p = PORT + '/' + file;
  const src = fs.readFileSync(p, 'utf8');
  const n = src.split(oldText).length - 1;
  if (n !== 1) throw new Error(`[${label}] expected exactly 1 match in ${file}, found ${n}`);
  fs.writeFileSync(p, src.replace(oldText, newText));
  console.log('OK  ' + label);
}

// 1. Register the new schema module.
edit('schema/index.js', 'schema/index.js registers xeve',
  '  ...require("./economy"),\n];',
  '  ...require("./economy"),\n  ...require("./xeve"),\n];');

// 2. Add the xeve config domain.
edit('manager.js', 'DOMAIN_NAMES gains xeve',
  '  "economy",\n]);',
  '  "economy",\n  "xeve",\n]);');

// 3. Let a schema module declare its own domain/section instead of prefix routing.
edit('manager.js', 'buildDefinitions honours entry.domain/section',
  '  return active.map((entry) => {\n' +
  '    const configFile = configDomainForKey(entry.key);\n' +
  '    const section = configSectionForKey(configFile, entry.key);',
  '  return active.map((entry) => {\n' +
  '    // A schema module may declare its own domain and section rather than relying\n' +
  '    // on the key-prefix routing below. The X-Eve module does, so its settings stay\n' +
  '    // together in config/xeve.json and can be added or removed as a unit.\n' +
  '    const configFile = entry.domain || configDomainForKey(entry.key);\n' +
  '    const section = entry.section || configSectionForKey(configFile, entry.key);');

// 4. Paths for the two flat X-Eve override layers.
edit('manager.js', 'x-eve profile paths',
  '  const legacySharedConfigPath = path.join(rootDir, "evejs.config.json");',
  '  const legacySharedConfigPath = path.join(rootDir, "evejs.config.json");\n' +
  '  const xEveProfilePath = path.join(rootDir, "evejs.config.x-eve.json");\n' +
  '  const xEveLocalConfigPath = path.join(rootDir, "evejs.config.x-eve.local.json");');

// 5. The loader for those layers, placed next to readVersion.
edit('manager.js', 'loadXEveProfiles helper',
  '  function loadState() {',
  '  // X-Eve Living Universe ships a flat evejs.config.x-eve.json profile and reads an\n' +
  '  // optional evejs.config.x-eve.local.json beside it. Both are flat key -> value maps,\n' +
  '  // the scheme the mod was written against on 0.12.3.1. They layer above config/*.json\n' +
  '  // and below EVEJS_* env, which preserves the precedence the mod documents. Values are\n' +
  '  // applied to the resolved config only; they are never written back into config/*.json.\n' +
  '  function loadXEveProfiles(target, errors) {\n' +
  '    const applied = new Map();\n' +
  '    const layers = [\n' +
  '      { label: "evejs.config.x-eve.json", filePath: xEveProfilePath },\n' +
  '      { label: "evejs.config.x-eve.local.json", filePath: xEveLocalConfigPath },\n' +
  '    ];\n' +
  '    for (const layer of layers) {\n' +
  '      let raw = null;\n' +
  '      try {\n' +
  '        raw = readJsonFile(layer.filePath);\n' +
  '      } catch (error) {\n' +
  '        errors.push(error.message);\n' +
  '        continue;\n' +
  '      }\n' +
  '      if (!raw) continue;\n' +
  '      for (const [key, value] of Object.entries(raw)) {\n' +
  '        const entry = definitionByKey.get(key);\n' +
  '        if (!entry) {\n' +
  '          errors.push(`${layer.label} contains unknown setting ${JSON.stringify(key)}.`);\n' +
  '          continue;\n' +
  '        }\n' +
  '        try {\n' +
  '          target[entry.key] = coerceConfigValue(entry, value);\n' +
  '          applied.set(entry.key, layer.label);\n' +
  '        } catch (error) {\n' +
  '          errors.push(`${layer.label} ${key}: ${error.message}`);\n' +
  '        }\n' +
  '      }\n' +
  '    }\n' +
  '    return applied;\n' +
  '  }\n' +
  '\n' +
  '  function loadState() {');

// 6. Apply the layers between config/*.json and EVEJS_* env.
edit('manager.js', 'loadState applies x-eve layers',
  '    errors.push(...validateRelations(persistedConfig));\n' +
  '    const envConfig = loadEnvironment(errors);',
  '    const xEveSources = loadXEveProfiles(persistedConfig, errors);\n' +
  '    errors.push(...validateRelations(persistedConfig));\n' +
  '    const envConfig = loadEnvironment(errors);');

// 7. Report x-eve provenance in the sources map.
edit('manager.js', 'sources map reports x-eve provenance',
  '        : persistedPresence.has(entry.key)\n' +
  '          ? `config/${entry.configFile}.json`\n' +
  '          : "default",',
  '        : xEveSources.has(entry.key)\n' +
  '          ? xEveSources.get(entry.key)\n' +
  '          : persistedPresence.has(entry.key)\n' +
  '            ? `config/${entry.configFile}.json`\n' +
  '            : "default",');

// 8. Expose the new paths alongside the legacy ones.
edit('manager.js', 'state exposes x-eve paths',
  '        versionConfigPath,\n' +
  '        legacyLocalConfigPath,\n' +
  '        legacySharedConfigPath,\n' +
  '      },',
  '        versionConfigPath,\n' +
  '        legacyLocalConfigPath,\n' +
  '        legacySharedConfigPath,\n' +
  '        xEveProfilePath,\n' +
  '        xEveLocalConfigPath,\n' +
  '      },');

// 9. The Sandbox's writer for the local x-eve profile (b29, pilot count): validates like saveConfig, merges one flat key into
// evejs.config.x-eve.local.json (above the profile, below env) and reloads. Kept identical to the LU manager.js hunk.
edit('manager.js', 'saveLocalProfile helper',
  '  function saveConfig(rawValues = {}, options = {}) {',
  '  // The player Sandbox writes a few LU keys here (featureSettings.js `localProfile`): evejs.config.x-eve.local.json is layered ABOVE the\n' +
  '  // x-eve profile and below EVEJS_* env, and an update keeps the install\'s copy, so a choice made there beats a pin in the profile on\n' +
  '  // every install, new or old. A flat key -> value map, the scheme loadXEveProfiles reads. Values are checked like saveConfig\'s.\n' +
  '  function saveLocalProfile(rawValues = {}) {\n' +
  '    validateValues(rawValues, loadState().persistedConfig);\n' +
  '    let local = {};\n' +
  '    try { local = readJsonFile(xEveLocalConfigPath) || {}; } catch (error) { throw new ConfigValidationError([error.message]); }\n' +
  '    const next = { ...local };\n' +
  '    for (const key of Object.keys(rawValues)) next[key] = coerceConfigValue(definitionByKey.get(key), rawValues[key]);\n' +
  '    atomicWriteJson(xEveLocalConfigPath, next);\n' +
  '    const state = loadState();\n' +
  '    applyState(state);\n' +
  '    return state;\n' +
  '  }\n' +
  '\n' +
  '  function saveConfig(rawValues = {}, options = {}) {');

// 10. ... and its export next to the stock saveLocalConfig alias.
edit('manager.js', 'saveLocalProfile export',
  '    saveLocalConfig: { value: saveConfig },',
  '    saveLocalConfig: { value: saveConfig },\n' +
  '    saveLocalProfile: { value: saveLocalProfile },');

console.log('\nall 10 edits applied');
