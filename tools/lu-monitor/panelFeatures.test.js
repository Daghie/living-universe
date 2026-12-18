"use strict";
/**
 * b26 #530: the LU features list (app/playerFeatures.js), as both Sandboxes draw it.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/panelFeatures.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const ANSWER = { ok: true, revision: "r1", withoutSetting: ["Fleet foe tags (#482)", "Booster parking (#486)"], settings: [
  { id: "livingUniverseNoobMinersEnabled", label: "Fearless entry-level miners", group: "LU pilots", kind: "boolean",
    value: false, applies: "live", appliesText: "Applies at once.", note: "n1", locked: false },
  { id: "livingUniverseOreAnomalyMiningPercent", label: "Miners at ore anomalies", group: "LU pilots", kind: "number",
    unit: "%", value: 25, choices: [0, 25], allowed: "from 0 to 100", applies: "live", appliesText: "Applies at once.",
    note: "n2", locked: false },
  { id: "playerCorpScheduleSpread", label: "Member logon times", group: "LU Corp (Dynamic Corp)", kind: "choice",
    choices: ["clusters", "flat"], value: "clusters", applies: "restart", appliesText: "Applies at the next server start.",
    note: "n3", locked: true, readOnly: true, lockedReason: "Owned by LU Corp: change it in config/xeve.json.", source: "env",
    configFile: "config/xeve.json" },
] };

test("each feature shows its value, when a change applies, its range and why it is locked", async () => {
  const view = await import("./app/playerFeatures.js");
  const html = view.featuresHtml(ANSWER, { prefix: "p" });
  for (const text of ["LU pilots", "LU Corp (Dynamic Corp)", "Fearless entry-level miners", "Off", "Turn on",
    "25 %", "from 0 to 100", "Applies at once.", "Applies at the next server start.", "Owned by LU Corp: change it in config/xeve.json.", "Read-only",
    "No switch exists yet (feature owner) for: Fleet foe tags (#482), Booster parking (#486)"]) {
    assert.ok(html.includes(text), `shows ${text}`);
  }
  assert.doesNotMatch(html, /data-feature="playerCorpScheduleSpread"/, "an LU Corp key has no control at all");
  assert.doesNotMatch(html, /from env/, "the player list names no source");
  const debug = view.featuresHtml(ANSWER, { prefix: "o", debug: true });
  assert.match(debug, /playerCorpScheduleSpread in config\/xeve\.json \(from env\)/);
  assert.match(view.featuresHtml({ online: false, error: "The server is not running." }), /not running/);
});

test("a typed value is a number or nothing", async () => {
  const view = await import("./app/playerFeatures.js");
  assert.equal(view.typedNumber("25"), 25);
  assert.equal(view.typedNumber(" 12.5 "), 12.5);
  assert.equal(view.typedNumber("abc"), null);
  assert.equal(view.typedNumber(""), null);
});

test("the AI pilot count is a pick of sizes with a memory line each: no free number box, red lines are marked, the current size is marked", async () => {
  const view = await import("./app/playerFeatures.js");
  const answer = { ok: true, revision: "r2", settings: [{ id: "livingUniversePopulationSize", label: "AI pilots living in your world",
    group: "LU pilots", kind: "number", unit: "pilots", value: 10000, choices: [5000, 10000, 15000, 20000], choicesOnly: true,
    applies: "restart", appliesText: "Applies at the next server start.", note: "Pilots already working stay.", locked: false,
    choiceInfo: [
      { value: 5000, level: "ok", text: "5,000 pilots: memory 3.5-4 GB while running." },
      { value: 10000, level: "ok", text: "10,000 pilots: memory about 4.5 GB while running (estimates)." },
      { value: 15000, level: "red", text: "15,000 pilots: ... more than 70% of this computer's 8 GB. Experimental" },
    ] }] };
  const html = view.featuresHtml(answer, { prefix: "p" });
  assert.equal((html.match(/data-feature="livingUniversePopulationSize"/g) || []).length, 4, "one button per size");
  assert.match(html, /data-value="10000" aria-pressed="true">10,000 pilots</, "the current size is pressed");
  assert.doesNotMatch(html, /<input /, "no typed number box for a pick-only size");
  assert.doesNotMatch(html, /data-feature-apply/);
  assert.match(html, /<li class="">5,000 pilots: memory 3\.5-4 GB/);
  assert.match(html, /<li class=" current">10,000 pilots/, "the current size's line is marked");
  assert.match(html, /<li class="bad">15,000 pilots: \.\.\. more than 70%/, "a size too big for this computer is red");
  assert.match(html, /Applies at the next server start\./);
  // A setting without choiceInfo (every other number setting) still has its typed box.
  assert.match(view.featuresHtml(ANSWER, { prefix: "p" }), /<input /);
});

test("the pilot-count card shows the last resize as one escaped line, only when there is one", async () => {
  const view = await import("./app/playerFeatures.js");
  const base = { id: "livingUniversePopulationSize", label: "AI pilots living in your world", group: "LU pilots", kind: "number", unit: "pilots",
    value: 5000, choices: [5000, 10000], choicesOnly: true, applies: "restart", appliesText: "Applies at the next server start.", note: "n", locked: false };
  const html = view.featuresHtml({ ok: true, revision: "r", settings: [{ ...base, lastResize: "World size 10,000 -> 5,000: 4,960 pilots left at this start, <b>210</b> finish." }] });
  assert.match(html, /<div class="notes lastresize">Last resize: World size 10,000 -&gt; 5,000: 4,960 pilots left at this start, &lt;b&gt;210&lt;\/b&gt; finish\.<\/div>/);
  assert.doesNotMatch(view.featuresHtml({ ok: true, revision: "r", settings: [base] }), /Last resize/);
});

// Owner 22 Nov: the right-hand features panel "looks really off". A row of size buttons sat in an
// auto-width column beside the text and squeezed it to a word per line (the pilot-count row ~1,800 px tall).
test("a row of size buttons goes under its label; an on/off button and Read-only stay on the right", async () => {
  const view = await import("./app/playerFeatures.js");
  const rows = view.featuresHtml(ANSWER, { prefix: "p" }).split('<div class="feature').slice(1);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /^"><div class="fhead"><b>Fearless entry-level miners/, "an on/off row is not stacked");
  assert.match(rows[0], /<div class="fctl"><button type="button" data-feature="livingUniverseNoobMinersEnabled"/);
  assert.match(rows[1], /^ stacked"><div class="fhead"><b>Miners at ore anomalies/, "a number row is stacked");
  assert.match(rows[1], /<div class="fctl"><button[^]*<input id="pfeat-livingUniverseOreAnomalyMiningPercent"[^]*data-feature-apply/);
  assert.match(rows[2], /^ locked"><div class="fhead">/, "a read-only choice row keeps its one word on the right");
  assert.match(rows[2], /<div class="fctl"><span class="muted">Read-only<\/span><\/div><\/div>/);
  const pick = view.featuresHtml({ ok: true, revision: "r", settings: [{ id: "livingUniversePopulationSize", label: "AI pilots",
    group: "LU pilots", kind: "number", unit: "pilots", value: 5000, choices: [5000, 10000], choicesOnly: true,
    applies: "restart", appliesText: "Applies at the next server start.", note: "n", locked: false }] });
  assert.match(pick, /<div class="feature stacked"><div class="fhead">/, "the AI pilot count is stacked");
});

test("both Sandboxes style the features rows: controls in a wrapping row, stacked rows full width, badges unbroken", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const player = fs.readFileSync(path.join(__dirname, "app/player.css"), "utf8");
  const operator = fs.readFileSync(path.join(__dirname, "app/panel.css"), "utf8");
  for (const [name, css, scope] of [["player.css", player, ""], ["panel.css", operator, "#sandfeatures "]]) {
    const rule = (selector) => {
      const at = css.indexOf(`${scope}${selector} {`);
      assert.ok(at >= 0, `${name} has ${scope}${selector}`);
      return css.slice(at, css.indexOf("}", at));
    };
    assert.match(rule(".feature"), /grid-template-columns: minmax\(0, 1fr\) auto/, `${name}: the text column may shrink, never to a word`);
    assert.match(rule(".feature > .fctl"), /flex-wrap: wrap/, `${name}: buttons wrap`);
    assert.match(rule(".feature.stacked"), /grid-template-columns: minmax\(0, 1fr\);/, `${name}: a stacked row is one column`);
    assert.match(rule(".feature.stacked > .fctl"), /grid-column: 1; grid-row: 2/, `${name}: stacked buttons sit under the label`);
    assert.match(rule(".applies"), /display: inline-block/, `${name}: the "applies" badge never splits across lines`);
  }
  // The old rule pinned whatever came last to column 2 (it no longer may: the control has a class).
  assert.doesNotMatch(player, /\.feature > div:last-child/);
});
