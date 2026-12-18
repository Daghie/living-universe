"use strict";
/**
 * The inspector's router, without a page.
 *
 *   node --test tools/lu-monitor/entityRouter.test.js
 *
 * app/entityRouter.js touches no DOM, so it is imported directly rather than
 * mounted through panelDom.js.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "app", "entityRouter.js")).href);

test("refs round-trip for every entity type", async () => {
  const { parseRef, formatRef } = await load();
  const samples = {
    system: "30000142",
    fleet: "flight-7f3a",
    pilot: "industry-2126000001",
    corp: "1000035",
    base: "60003760-1000035",
    crew: "42",
    hunt: "hunt:30002187:3",
    faction: "500001",
  };
  for (const [type, id] of Object.entries(samples)) {
    const text = formatRef(type, id);
    assert.deepEqual(parseRef(text), { ok: true, type, id }, text);
  }
});

test("a faction is its server ID, in a ref and in a link", async () => {
  const { parseRef, parseHash, formatHash } = await load();
  assert.equal(parseRef("faction:Caldari State").ok, false, "never its name");
  assert.match(parseRef("faction:caldari").reason, /faction ID is a positive number/);
  const hash = formatHash({ type: "faction", id: "500001", tab: "territory", ws: "conflict" });
  assert.equal(hash, "#/faction/500001/territory?ws=conflict");
  assert.deepEqual(parseHash(hash), { ok: true, type: "faction", id: "500001", tab: "territory", ws: "conflict" });
});

test("a bad ref is refused with a reason and never throws", async () => {
  const { parseRef } = await load();
  for (const text of ["", "system", "planet:1", "system:abc", "system:0", "base:60003760",
    "corp:-4", "fleet:has space", "pilot:a/b", null, undefined]) {
    const answer = parseRef(text);
    assert.equal(answer.ok, false, String(text));
    assert.ok(answer.reason, "a reason for " + String(text));
  }
  assert.match(parseRef("planet:1").reason, /planet/);
  assert.match(parseRef("base:60003760").reason, /stationID/);
});

test("hashes round-trip with and without a tab and a workspace", async () => {
  const { parseHash, formatHash } = await load();
  const cases = [
    { type: "fleet", id: "flight-1", tab: "", ws: "" },
    { type: "pilot", id: "npc-9", tab: "cargo", ws: "" },
    { type: "system", id: "30000142", tab: "traffic", ws: "atlas" },
    { type: "hunt", id: "hunt:1:2", tab: "", ws: "conflict" },
  ];
  for (const entry of cases) {
    const hash = formatHash(entry);
    assert.deepEqual(parseHash(hash), { ok: true, ...entry }, hash);
  }
  assert.equal(formatHash({ type: "pilot", id: "npc-9", tab: "fit" }), "#/pilot/npc-9/fit");
});

test("an empty hash is no entity and no complaint; a malformed one says why", async () => {
  const { parseHash } = await load();
  assert.deepEqual(parseHash(""), { ok: false, empty: true, reason: "" });
  assert.deepEqual(parseHash("#"), { ok: false, empty: true, reason: "" });
  for (const hash of ["#fleet/1", "#/fleet", "#/fleet/1/fit/extra", "#/moon/1",
    "#/system/Jita", "#/pilot/%E0%A4%A", "#/pilot/x/Bad Tab", "#/pilot/x?ws=NOPE!"]) {
    const answer = parseHash(hash);
    assert.equal(answer.ok, false, hash);
    assert.ok(answer.reason, "a reason for " + hash);
  }
});

test("a hash that names only a workspace is no entity, and carries the workspace", async () => {
  const { parseHash } = await load();
  assert.deepEqual(parseHash("#/?ws=population"), { ok: false, empty: true, reason: "", ws: "population" });
  const bad = parseHash("#/?ws=NOPE!");
  assert.equal(bad.ok, false);
  assert.ok(!bad.empty && bad.reason, "a malformed workspace is refused with a reason");
});

test("history truncates forward entries when something new is opened", async () => {
  const { createHistory } = await load();
  const history = createHistory();
  history.open("system", "1");
  history.open("fleet", "a");
  history.open("pilot", "p");
  assert.deepEqual(history.back(), { type: "fleet", id: "a", tab: "" });
  assert.ok(history.canForward());
  history.open("corp", "7");
  assert.equal(history.canForward(), false);
  assert.deepEqual(history.crumbs(10).map((e) => e.type), ["system", "fleet", "corp"]);
});

test("history holds fifty entries and drops the oldest", async () => {
  const { createHistory, HISTORY_LIMIT } = await load();
  assert.equal(HISTORY_LIMIT, 50);
  const history = createHistory();
  for (let i = 1; i <= 60; i += 1) history.open("system", String(i));
  assert.equal(history.size(), 50);
  let steps = 0;
  while (history.canBack()) { history.back(); steps += 1; }
  assert.equal(steps, 49);
  assert.equal(history.current().id, "11");
});

test("re-opening the current entity does nothing", async () => {
  const { createHistory } = await load();
  const history = createHistory();
  history.open("fleet", "a", "members");
  history.open("fleet", "a", "route");
  assert.equal(history.size(), 1);
  assert.equal(history.current().tab, "members");
  assert.equal(history.canBack(), false);
});

test("each entry remembers the tab it was left on", async () => {
  const { createHistory } = await load();
  const history = createHistory();
  history.open("pilot", "p");
  history.setTab("cargo");
  history.open("corp", "9");
  history.setTab("fleets");
  assert.equal(history.back().tab, "cargo");
  assert.equal(history.forward().tab, "fleets");
});

test("crumbs(n) are the last n entries up to the current one, oldest first", async () => {
  const { createHistory } = await load();
  const history = createHistory();
  assert.deepEqual(history.crumbs(3), []);
  for (const id of ["1", "2", "3", "4", "5"]) history.open("system", id);
  assert.deepEqual(history.crumbs(3).map((e) => e.id), ["3", "4", "5"]);
  history.back();
  history.back();
  assert.deepEqual(history.crumbs(2).map((e) => e.id), ["2", "3"]);
  assert.deepEqual(history.crumbs(10).map((e) => e.id), ["1", "2", "3"]);
});
