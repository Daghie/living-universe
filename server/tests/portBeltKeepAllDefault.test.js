"use strict";

// Port 261126.2, W5 (owner decision 29 Nov Q-BELTS: keep visited belts visible; R32 conditions): asteroidBeltBootKeep defaults to "all", and the installer step
// tools/lu-update/set-belt-keep-all.py sets it in existing worlds. 'off' stays the stock drop, byte for byte (portBeltBootKeep.test.js rows keep running).
//   K1 schema default "all", shipped config "all", hint text names the default and the installer; 'duty' and 'off' stay allowed
//   K2 the installer turns an existing world's "off" into "all": only that line changes, backup kept and byte-equal
//   K3 a second run is a no-op that says so (no second backup)
//   K4 a profile (evejs.config.x-eve*.json) pinning another value is REFUSED (exit 2, file untouched); a profile pinning "all" passes
//   K5 a hand-set explicit value ("duty") is kept with the reason; --force sets "all"
//   K6 --dry-run touches nothing; an absent key leaves the file untouched (the schema default applies); a duplicated key is refused
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "tools", "lu-update", "set-belt-keep-all.py");
const KEY = "asteroidBeltBootKeep";

test("K1: schema default all, shipped config all, hint names the default and the installer", () => {
  const entry = require("../src/config/schema/xeve.js").find(row => row.key === KEY);
  assert.equal(entry.defaultValue, "all");
  assert.deepEqual(entry.allowedValues, ["off", "duty", "all"]);
  assert.match(entry.validValues, /Default all/);
  assert.match(entry.validValues, /set-belt-keep-all\.py/);
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "xeve.json"), "utf8"));
  assert.equal(shipped.livingUniverse[KEY], "all");
});

function install(files) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "beltkeep-"));
  fs.mkdirSync(path.join(dir, "config"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const run = (dir, ...flags) => spawnSync("python3", ["-I", SCRIPT, dir, ...flags], { encoding: "utf8" });
const xeve = value => `{\n  "livingUniverse": {\n    "a": 1,\n    "${KEY}": ${value},\n    "b": [1, 2]\n  }\n}\n`;
const read = dir => fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8");
const backups = dir => fs.readdirSync(path.join(dir, "config")).filter(n => n.includes(".pre-beltkeep-"));

test("K2: an existing world's off becomes all - only that line changes, the backup is byte-equal", () => {
  const dir = install({ "config/xeve.json": xeve('"off"') });
  const res = run(dir);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(read(dir), xeve('"off"').replace('"off"', '"all"'));
  assert.equal(backups(dir).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "config", backups(dir)[0]), "utf8"), xeve('"off"'), "the backup is the original");
  assert.match(res.stdout, /RESULT: asteroidBeltBootKeep 'off' -> all/);
});

test("K3: a second run changes nothing and says so; no second backup", () => {
  const dir = install({ "config/xeve.json": xeve('"off"') });
  assert.equal(run(dir).status, 0);
  const again = run(dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already all/);
  assert.equal(backups(dir).length, 1);
  assert.equal(read(dir), xeve('"all"'));
});

test("K4: a profile pinning another value is refused with the file untouched; a profile pinning all passes", () => {
  const pinned = install({ "config/xeve.json": xeve('"off"'), "evejs.config.x-eve.json": JSON.stringify({ [KEY]: "off" }) });
  const res = run(pinned);
  assert.equal(res.status, 2); assert.match(res.stdout, /REFUSED/);
  assert.equal(read(pinned), xeve('"off"'));
  assert.equal(backups(pinned).length, 0);
  const ok = install({ "config/xeve.json": xeve('"off"'), "evejs.config.x-eve.json": JSON.stringify({ [KEY]: "all" }) });
  assert.equal(run(ok).status, 0);
  assert.equal(read(ok), xeve('"all"'));
});

test("K5: a hand-set explicit value (duty) is kept with the reason; --force sets all", () => {
  const dir = install({ "config/xeve.json": xeve('"duty"') });
  const kept = run(dir);
  assert.equal(kept.status, 0);
  assert.match(kept.stdout, /explicit choice/); assert.match(kept.stdout, /--force/);
  assert.equal(read(dir), xeve('"duty"'));
  assert.equal(backups(dir).length, 0);
  const forced = run(dir, "--force");
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(read(dir), xeve('"all"'));
  assert.equal(backups(dir).length, 1);
});

test("K6: --dry-run touches nothing; an absent key leaves the file alone; a duplicated key is refused", () => {
  const dry = install({ "config/xeve.json": xeve('"off"') });
  const res = run(dry, "--dry-run");
  assert.equal(res.status, 0); assert.match(res.stdout, /DRY RUN/);
  assert.equal(read(dry), xeve('"off"')); assert.equal(backups(dry).length, 0);
  const absentText = `{\n  "livingUniverse": { "a": 1 }\n}\n`;
  const absent = install({ "config/xeve.json": absentText });
  const r2 = run(absent);
  assert.equal(r2.status, 0); assert.match(r2.stdout, /absent/);
  assert.equal(read(absent), absentText); assert.equal(backups(absent).length, 0);
  const twice = install({ "config/xeve.json": `{\n  "a": { "${KEY}": "off" },\n  "b": { "${KEY}": "off" }\n}\n` });
  const r3 = run(twice);
  assert.equal(r3.status, 2); assert.match(r3.stdout, /REFUSED/);
});
