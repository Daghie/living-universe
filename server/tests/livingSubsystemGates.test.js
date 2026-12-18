"use strict";

// The subsystem gate declarations, and the scan that stops the copies coming back.
//
// Sibling of livingClampDeclarations.test.js, for the same reason and with the
// same shape: a config key read in more than one place is a key two authors can
// disagree about. The clamps test pins numbers; this one pins booleans and, more
// importantly, pins the READ ITSELF -- the last test below walks server/src and
// fails on a new inline `config.<declaredKey>`, which is what 107 of them grew
// out of.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "../src");
const gates = require(path.join(SRC, "./config/subsystemGates"));
const schema = require(path.join(SRC, "./config/schema/xeve.js"));

const schemaByKey = new Map(schema.map((entry) => [entry.key, entry]));
const ids = Object.keys(gates.GATES);

test("every declared gate names a key the schema actually defines", () => {
  for (const id of ids) {
    assert.ok(
      schemaByKey.has(gates.GATES[id].key),
      `"${id}" declares "${gates.GATES[id].key}", which is not in config/schema/xeve.js`,
    );
  }
});

// The reason rule 3 exists. Four keys the schema ships as `true` were read as
// `!== true`, so an absent key resolved to OFF against a schema saying ON.
test("every declared default is the schema's shipped default", () => {
  for (const id of ids) {
    const gate = gates.GATES[id];
    assert.strictEqual(
      gate.defaultValue,
      schemaByKey.get(gate.key).defaultValue,
      `"${id}" defaults to ${gate.defaultValue} but the schema ships `
        + `${schemaByKey.get(gate.key).defaultValue} for "${gate.key}"`,
    );
  }
});

test("no config key is declared by two gates", () => {
  const seen = new Map();
  for (const id of ids) {
    const { key } = gates.GATES[id];
    assert.ok(
      !seen.has(key),
      `"${key}" is declared by both ${seen.get(key)} and ${id} — that is the `
        + "two-readers-one-key defect, whether or not they agree today",
    );
    seen.set(key, id);
  }
});

test("every requires names a declared gate, and no chain loops", () => {
  for (const id of ids) {
    const chain = gates.gatesOf(id);
    assert.strictEqual(chain[chain.length - 1].id, id, `${id} is not last in its own chain`);
    assert.strictEqual(
      new Set(chain.map((gate) => gate.id)).size,
      chain.length,
      `${id}'s chain repeats a gate, so requires forms a loop`,
    );
  }
});

test("a gate is off when any link in its chain is off", () => {
  // The two-key gate the item warned about. A single-key helper would let roaming
  // run on a server with the conflict engine switched off.
  assert.strictEqual(
    gates.isEnabled("livingConflict.roaming", {
      livingConflictEnabled: true,
      livingConflictRoamingEnabled: true,
    }),
    true,
  );
  assert.strictEqual(
    gates.isEnabled("livingConflict.roaming", {
      livingConflictEnabled: false,
      livingConflictRoamingEnabled: true,
    }),
    false,
  );

  // The hireling chain: three links, and the master switch alone is not enough.
  assert.strictEqual(
    gates.isEnabled("industrialHirelings.mining", {
      livingUniverseEnabled: true,
      industrialHirelingsEnabled: true,
      industrialHirelingsMiningEnabled: true,
    }),
    true,
  );
  assert.strictEqual(
    gates.isEnabled("industrialHirelings.mining", {
      livingUniverseEnabled: false,
      industrialHirelingsEnabled: true,
      industrialHirelingsMiningEnabled: true,
    }),
    false,
  );
});

// The escape hatch, and the one real case for it. industrialHirelingRuntime's
// deployCrew needs the crews key for a combat wing WITHOUT the mining role key,
// because a wing escorts rather than mines -- so the crews key has two parents
// depending on the contract kind, which a single `requires` cannot express and a
// second declaration of the key would make into the defect this file prevents.
test("isKeyEnabled reads one key without its chain", () => {
  const miningOff = {
    livingUniverseEnabled: true,
    industrialHirelingsEnabled: true,
    industrialHirelingsMiningEnabled: false,
    industrialMiningCrewsEnabled: true,
  };
  // The chain says no, because it includes the mining role.
  assert.strictEqual(gates.isEnabled("industrialMiningCrews", miningOff), false);
  // The key alone says yes, which is what a combat wing asks -- having
  // established `industrialHirelings` itself in the same condition.
  assert.strictEqual(gates.isKeyEnabled("industrialMiningCrews", miningOff), true);
  assert.strictEqual(
    gates.isKeyEnabled("industrialMiningCrews", { ...miningOff, industrialMiningCrewsEnabled: false }),
    false,
  );
});

test("an absent key resolves to the schema default, not to off", () => {
  // livingConflictEnabled ships `true`. Read as `!== true` against a config that
  // does not carry the key -- a hand-built test config, a partially written
  // xeve.json -- the old inline read answered OFF.
  assert.strictEqual(gates.isEnabled("livingConflict", {}), true);
  assert.strictEqual(gates.isEnabled("livingConflict", { livingConflictEnabled: false }), false);

  // livingEconomyEnabled ships `true` since b35, so the same reader answers ON here. The
  // point is that the answer comes from the schema either way.
  assert.strictEqual(gates.isEnabled("livingEconomy", {}), true);
  assert.strictEqual(gates.isEnabled("livingEconomy", { livingEconomyEnabled: false }), false);
  assert.strictEqual(gates.isEnabled("livingEconomy", { livingEconomyEnabled: true }), true);

  // A non-boolean is not a vote. "false", 0 and null all used to resolve through
  // whichever of `=== true` / `!== false` the site happened to use.
  assert.strictEqual(gates.isEnabled("livingConflict", { livingConflictEnabled: "false" }), true);
  // 1 is not a boolean, so it is not a vote: the schema default answers, which is ON since b35.
  assert.strictEqual(gates.isEnabled("livingEconomy", { livingEconomyEnabled: 1 }), true);
});

test("the off shape is not success, and says so without a string comparison", () => {
  const result = gates.disabledResult("livingEconomy", { livingEconomyEnabled: false });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.disabled, true);
  assert.strictEqual(result.errorMsg, "LIVING_ECONOMY_DISABLED");
  assert.strictEqual(result.data.enabled, false);
  assert.strictEqual(result.data.disabledBy, "livingEconomyEnabled");
});

// The codes are the tree's own, and this is the test that says so: a rename here
// is a client-visible change, because verify scripts assert these strings and the
// panel prints them.
test("the errorMsg names the link that is off, not the id asked about", () => {
  const masterOff = gates.disabledResult("industrialHirelings.remoteSites", {
    livingUniverseEnabled: true,
    industrialHirelingsEnabled: false,
    industrialHirelingsRemoteSitesEnabled: true,
  });
  assert.strictEqual(masterOff.errorMsg, "INDUSTRIAL_HIRELINGS_DISABLED");

  const featureOff = gates.disabledResult("industrialHirelings.remoteSites", {
    livingUniverseEnabled: true,
    industrialHirelingsEnabled: true,
    industrialHirelingsRemoteSitesEnabled: false,
  });
  assert.strictEqual(featureOff.errorMsg, "INDUSTRIAL_HIRELING_REMOTE_SITES_DISABLED");
});

test("describe reports the gate on every path, on and off", () => {
  // The half of rule 2 the hireling reconciles broke: they reported `enabled`
  // only when it was false, so a caller reading data.enabled on a successful run
  // got undefined and could not tell the two apart.
  const on = gates.describe("livingEconomy", { livingEconomyEnabled: true });
  assert.strictEqual(on.enabled, true);
  assert.strictEqual(on.disabledBy, null);
  assert.deepStrictEqual(on.gates, { livingEconomyEnabled: true });

  const off = gates.describe("livingEconomy", { livingEconomyEnabled: false });
  assert.strictEqual(off.enabled, false);
  assert.strictEqual(off.disabledBy, "livingEconomyEnabled");
  assert.deepStrictEqual(off.gates, { livingEconomyEnabled: false });
});

test("an undeclared id throws where it is cheap to notice", () => {
  assert.throws(() => gates.isEnabled("livingWishfulThinking", {}), /Unknown subsystem gate/);
  assert.throws(() => gates.keyOf("nope"), /Unknown subsystem gate/);
});

test("the descriptors read their gateKey from the declaration", () => {
  // The item's first "done" bullet: one helper reading the same key the
  // descriptor's gateKey names, so the host and the non-tick callers cannot
  // disagree. Checked against the real descriptors, not a copy of their values.
  const modules = path.join(SRC, "space/npc/ambientTraffic/livingModules");
  const expected = {
    "ambientTraffic.js": "ambientTraffic",
    "livingConflict.js": "livingConflict",
    "livingEconomy.js": "livingEconomy",
    "livingRoaming.js": "livingConflict.roaming",
    "livingUniverse.js": "livingUniverse",
  };
  for (const [file, id] of Object.entries(expected)) {
    const descriptor = require(path.join(modules, file));
    assert.strictEqual(
      descriptor.gateKey,
      gates.keyOf(id),
      `${file} declares gateKey "${descriptor.gateKey}" but ${id} is "${gates.keyOf(id)}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// The scan. This is the test that keeps the file worth having.
// ---------------------------------------------------------------------------

// Files allowed to name a declared key without going through the reader, each for
// a reason that is not "it was easier". Anything else is a new inline gate read.
const ALLOWED = new Map([
  // The authority the declarations are checked against. It defines the keys.
  ["config/schema/xeve.js", "declares the keys"],
  // The declarations themselves.
  ["config/subsystemGates.js", "is the declaration"],
  // Help text and the config-key column of the panel's switch list: these print
  // the key NAME to an operator so they know what to edit in xeve.json. They are
  // strings in prose, not reads.
  ["_secondary/luMonitor/server.js", "prints key names in help text and the switch list"],
  // Same: the "set xeve.livingEconomyEnabled" it returns is advice to an
  // operator reading the panel, and this file has no requires at all -- it is a
  // pure projection over a state object, which is why the read model lives in it.
  // Adding one so a string could be assembled would cost more than it protects.
  ["space/npc/ambientTraffic/livingEconomyInspector.js", "names the key in operator advice"],
]);

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

test("nothing in server/src reads a declared gate key off config directly", () => {
  const declared = new Set(ids.map((id) => gates.GATES[id].key));
  // Anything ending in `config` followed by a declared key: `config.x`,
  // `activeConfig.x`, `defaultConfig.x`, `seams.config.x`, and the bracket form,
  // because config["livingEconomyEnabled"] is the same read wearing a hat.
  //
  // NOT every property access whose name happens to be a declared key -- the gate
  // state that describe() returns is read as `state.gates.livingUniverseEnabled`
  // in industrialHirelingContracts.js, and that IS the reader, not a bypass of it.
  //
  // This is a guard, not a proof: a read through a differently-named local
  // (`const cfg = ...; cfg.livingEconomyEnabled`) would pass. It catches the shape
  // all 125 of the originals had, which is the shape a new one will have too.
  const pattern = new RegExp(
    `[Cc]onfig(?:\\.|\\[\\s*["'])(${[...declared].join("|")})\\b`,
    "g",
  );
  const offenders = [];
  for (const file of listJsFiles(SRC)) {
    const relative = path.relative(SRC, file).split(path.sep).join("/");
    if (ALLOWED.has(relative)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/).entries()) {
      const [index, content] = line;
      // A key named inside a comment or a string is documentation, and this file
      // is full of it on purpose. Only code counts.
      const code = content.replace(/\/\/.*$/, "");
      if (/^\s*\*/.test(content)) continue;
      const match = pattern.exec(code);
      pattern.lastIndex = 0;
      if (match) offenders.push(`${relative}:${index + 1}  ${content.trim()}`);
    }
  }
  assert.deepStrictEqual(
    offenders,
    [],
    "these read a declared gate key directly instead of asking "
      + "config/subsystemGates.isEnabled():\n  " + offenders.join("\n  "),
  );
});
