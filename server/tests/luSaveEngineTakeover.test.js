"use strict";

// The port guard of LU's save engine. index.js and persistenceWorker.worker.js are stock EveJS; LU replaces some of
// their functions by one hook line. A new EveJS version that changes such a function merges without a conflict and
// would be ignored without a word. TAKEN_OVER pins the stock text LU's version was written against.
// Red = read the stock change, carry over what LU needs, then write the new hash.
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const STORE = path.join(__dirname, "../src/gameStore");
const HOOK = /^ {2}if \(lu\.on\) return lu\.(\w+)\([^\n]*\); \/\/ LU takes over\n/m;

const read = file => fs.readFileSync(path.join(STORE, file), "utf8").replace(/\r\n/g, "\n");
// The TAKEN_OVER table as text: requiring luSaveEngine.js would load the store's modules.
const pins = file => new Map([.../const TAKEN_OVER = \{\n([\s\S]*?)\n\};/.exec(read(file))[1].matchAll(/(\w+): "([0-9a-f]{16})"/g)]
  .map(([, name, hash]) => [name, hash]));

function takenOver(source) {
  const found = new Map();
  for (const [text] of source.matchAll(/^(?:async )?function \w+\([\s\S]*?^\}/gm)) {
    const hook = HOOK.exec(text);
    if (hook) found.set(hook[1], crypto.createHash("sha256").update(text.replace(HOOK, "")).digest("hex").slice(0, 16));
  }
  return found;
}

for (const [stock, lu, count] of [["index.js", "luSaveEngine.js", 24], ["persistenceWorker.worker.js", "luDirectLane.js", 2]]) {
  test(`${stock}: every function LU takes over still has the stock text LU was written against`, () => {
    const found = takenOver(read(stock));
    assert.equal(found.size, count, "count pinned");
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries(pins(lu)));
  });

  test(`${stock}: one changed character in a taken-over function is seen`, () => {
    const name = [...pins(lu).keys()][0];
    const source = read(stock);
    const at = source.indexOf("\n", source.indexOf(`lu.${name}(`)) + 1;
    const changed = takenOver(`${source.slice(0, at)}  // stock fix\n${source.slice(at)}`);
    assert.notEqual(changed.get(name), pins(lu).get(name));
  });
}
