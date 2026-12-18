"use strict";

require("./helpers/testEnv")();

// P5b of the owner's UI framework request: the LU Command HUD (window.py's RtsLayer) is drawn
// by tests/helpers/luCommand/hud_render.py against stand-in carbonui widgets. It records, per
// scenario and HUD part, the drawn text and, for every control the part drew, the luCommand RPCs
// that pressing it sends (method + exact payload). fixtures/luCommandHudBase.json is that record
// taken on the client BEFORE any part moved to a layout (base e90d94798): the migrated HUD must
// draw the same words in the same order and every control must send the same calls.
//
// Rows: the shipped client reproduces the base record; the record is not vacuous (every part
// and the order buttons are in it); a changed payload and a changed word each turn the
// comparison red (mutants on a copy of the client folder).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const RENDER = path.join(__dirname, "helpers", "luCommand", "hud_render.py");
const luCommand = require(path.join(__dirname, "..", "src", "_secondary", "luCommand", "server"));
const BASE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "luCommandHudBase.json"), "utf8"));

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

function render(clientDir, env = {}) {
  const run = spawnSync(python, ["-I", RENDER, clientDir], {
    encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env },
  });
  assert.equal(run.status, 0, `render failed: ${run.stderr || run.error}`);
  return JSON.parse(run.stdout);
}

function copyClient(edit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hud-mutant-"));
  for (const name of fs.readdirSync(CLIENT)) {
    const from = path.join(CLIENT, name);
    if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(dir, name));
  }
  edit(dir);
  return dir;
}

function editFile(dir, name, from, to) {
  const file = path.join(dir, name);
  const source = fs.readFileSync(file, "utf8");
  assert.ok(source.includes(from), `mutant anchor missing in ${name}: ${from}`);
  fs.writeFileSync(file, source.replace(from, to));
}

test("the shipped HUD draws the base words and sends the base calls for every control", { skip }, () => {
  assert.deepEqual(render(CLIENT), BASE);
});

test("the base record covers every HUD part, every scenario and the order controls", () => {
  const scenarios = Object.keys(BASE).sort();
  assert.deepEqual(scenarios, ["armed_goto", "armed_mine", "armed_ship", "combat_hostiles", "combat_op", "drawer_docked_many",
    "drawer_docked_none", "drawer_undocked", "empty", "grid_clear", "grid_empty", "grid_hostile", "grid_level", "grid_simulated", "many", "one_miner", "op_squad"]);
  let presses = 0;
  const methods = new Set();
  for (const name of scenarios) {
    assert.deepEqual(BASE[name].problems, [], name);
    assert.deepEqual(Object.keys(BASE[name].parts).sort(), ["grid_clear", "grid_empty", "grid_hostile", "grid_simulated"].includes(name) ? ["grid_overview", "grid_readout"]
      : ["banner", "card", "drawer", "feed", "roster", "topbar"], name);
    for (const part of Object.values(BASE[name].parts)) {
      for (const press of part.presses) {
        presses += 1;
        for (const [method] of press.calls) methods.add(method);
      }
    }
  }
  assert.ok(presses >= 60, `presses ${presses}`);
  for (const method of ["Order", "FleetOrder", "ReinforceOp", "Dismiss", "Hire", "GetState"]) {
    assert.ok(methods.has(method), `base record has no ${method} press`);
  }
});

test("mutant: a changed order payload turns the comparison red", { skip }, () => {
  const dir = copyClient((copy) => editFile(copy, "window.py", "payload = {'serial': serial, 'order': verb}",
    "payload = {'serial': serial, 'order': 'home'}"));
  try {
    assert.notDeepEqual(render(dir), BASE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutant: a changed word turns the comparison red", { skip }, () => {
  const dir = copyClient((copy) => editFile(copy, "window.py", "'<b>Nothing selected</b>'", "'<b>Nothing selecte</b>'"));
  try {
    assert.notDeepEqual(render(dir), BASE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- P5b C1: the banner and the feed are drawn from layouts/command.<part>.json ----

const PART_TYPES = {
  banner: ["banner_mode", "banner_what", "banner_keys"],
  feed: ["feed_head", "feed_rows", "feed_more"],
  card: ["card_head", "card_meter", "card_hulls", "card_orders", "card_side"],
  drawer: ["drawer_head", "drawer_list"],
  topbar: ["topbar_crumbs", "topbar_zoom", "topbar_search"],
  roster: ["roster_head", "roster_filters", "roster_foot", "roster_reserve", "roster_list", "roster_hostiles"],
  readout: ["readout_head", "readout_line"],
  overview: ["overview_head", "overview_others", "overview_rocks", "overview_ships", "overview_note"],
};

function layoutFile(layouts) {
  const keyed = {};
  for (const layout of layouts) keyed[`${layout.page}.${layout.tab}`] = layout;
  const file = path.join(os.tmpdir(), `hud-layouts-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(keyed));
  return file;
}

function renderWith(layouts, clientDir = CLIENT) {
  const file = layoutFile(layouts);
  try {
    return render(clientDir, { LU_HUD_LAYOUTS: file });
  } finally {
    fs.unlinkSync(file);
  }
}

const part = (name, tab) => ({ page: "command", tab, version: 1, blocks: name });
const types = (...kinds) => kinds.map((kind) => ({ type: kind }));

// What every control of a part sends: [hint, exact calls without the GetState refresh].
const sent = (record, scenario, partName) => record[scenario].parts[partName].presses
  .map((press) => [press.hint, press.calls.filter(([method]) => method !== "GetState")])
  .filter(([, calls]) => calls.length > 0);

test("the banner and feed layouts ship: ASCII, page command, names only this part's block types", () => {
  for (const tab of Object.keys(PART_TYPES)) {
    const file = path.join(CLIENT, "layouts", `command.${tab}.json`);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(Array.from(raw).every((char) => char.charCodeAt(0) < 128), `${tab} is ASCII`);
    const layout = JSON.parse(raw);
    assert.equal(layout.page, "command");
    assert.equal(layout.tab, tab);
    assert.deepEqual(layout.blocks.map((block) => block.type), PART_TYPES[tab], `${tab} lists its blocks in today's order`);
  }
});

test("the HUD layouts ride in the login module and stay out of the Corp chunk", () => {
  const command = luCommand.readLayouts(true);
  assert.deepEqual(Object.keys(command).sort(), ["command.banner", "command.card", "command.drawer", "command.feed", "command.overview", "command.readout", "command.roster", "command.topbar"]);
  assert.equal(Object.keys(luCommand.readLayouts()).some((key) => key.startsWith("command.")), false);
  const line = luCommand.readCommandLayoutsSource();
  assert.match(line, /^LU_UI_COMMAND_LAYOUTS_JSON = "/);
  assert.ok(Array.from(line).every((char) => char.charCodeAt(0) < 128));
  const login = luCommand.readClientSource();
  assert.ok(login.includes("LU_UI_COMMAND_LAYOUTS_JSON = "), "the login module carries the HUD layouts");
  assert.equal(login.split("\n")[0].startsWith("LU_CORP_WINDOW_MODE = "), true, "the mode stays on the first line");
  const chunk = luCommand.readClientPageSource("corp").text;
  assert.equal(chunk.includes("command.feed"), false, "the Corp chunk does not carry the HUD layouts");
});

test("no layout at all draws today's HUD: banner and feed from the built-in order", { skip }, () => {
  assert.deepEqual(renderWith([]), BASE);
});

test("a layout with an unknown block type, or one that fails while drawing, falls back to the built-in order", { skip }, () => {
  assert.deepEqual(renderWith([part(types("feed_head", "nope", "feed_rows"), "feed"),
    part(types("banner_mode", "feed_head"), "banner")]), BASE, "unknown / foreign type: validated away");
  const failing = [{ type: "feed_head" }, { type: "feed_rows", when: "len()" }, { type: "feed_more" }];
  assert.deepEqual(renderWith([part(failing, "feed")]), BASE, "a draw failure flushes and draws the built-in order");
});

test("a layout that passes the check and fails while drawing (when: len()) draws the built-in order in every part", { skip }, () => {
  // lu_ui_layout_problem checks names only: "len()" has the wrong arity and raises TypeError at draw time. The part
  // must roll back what it drew (the card has drawn its head and orders before the last block fails) and draw today's order.
  const layouts = Object.keys(PART_TYPES).map((tab) => {
    const kinds = PART_TYPES[tab];
    return part(kinds.map((kind, index) => (index === kinds.length - 1 ? { type: kind, when: "len()" } : { type: kind })), tab);
  });
  assert.deepEqual(renderWith(layouts), BASE, "every part falls back after a mid-draw failure, with its controls");
  const first = Object.keys(PART_TYPES).map((tab) => part(PART_TYPES[tab].map((kind, index) => (index === 0 ? { type: kind, when: "len()" } : { type: kind })), tab));
  assert.deepEqual(renderWith(first), BASE, "a failure on the first block falls back too");
});

test("a layout with a repeat block draws the built-in order: it cannot make Hire live undocked", { skip }, () => {
  const rebind = [{ type: "drawer_head" }, { type: "repeat", in: "[1]", as: "docked", blocks: [{ type: "drawer_list" }] }];
  const got = renderWith([part(rebind, "drawer")]);
  assert.deepEqual(sent(got, "drawer_undocked", "drawer"), [], "undocked: the rebinding layout sends no Hire");
  assert.deepEqual(got, BASE, "the whole record is the built-in one");
  const nested = [{ type: "drawer_head" }, { type: "drawer_list", blocks: [{ type: "repeat", in: "[1]", as: "docked", blocks: [] }] }];
  assert.deepEqual(renderWith([part(nested, "drawer")]), BASE, "a repeat nested in a block is refused too");
});

test("the layout drives the feed: order, presence; the banner: order", { skip }, () => {
  const swapped = renderWith([part(types("feed_rows", "feed_head", "feed_more"), "feed")]);
  const base = BASE.many.parts.feed.text;
  const head = swapped.many.parts.feed.text;
  assert.notDeepEqual(head, base, "rows before the head changes the drawn order");
  assert.equal(head.indexOf("EVENTS") > head.indexOf("now"), true, "EVENTS now comes after the first row");
  const noMore = renderWith([part(types("feed_head", "feed_rows"), "feed")]);
  assert.equal(base.includes("Mute info"), true);
  assert.equal(noMore.many.parts.feed.text.includes("Mute info"), false, "no feed_more block, no mute control");
  assert.equal(noMore.many.parts.feed.presses.length, BASE.many.parts.feed.presses.length, "rows stay pressable");
  const zero = renderWith([part(types("feed_rows"), "feed")]);
  assert.deepEqual(zero.empty.parts.feed.text, ["Nothing yet: fights, arrivals, full holds and deliveries show here."], "0 rows");
  assert.equal(zero.one_miner.parts.feed.text.includes("Alert 0"), true, "1 row");
  const reordered = renderWith([part(types("banner_what", "banner_mode", "banner_keys"), "banner")]);
  assert.notDeepEqual(reordered.armed_mine.parts.banner.text, BASE.armed_mine.parts.banner.text);
  assert.equal(reordered.armed_mine.parts.banner.text[0], "Click a system or a belt");
});

test("the layout drives the grid readout and overview: order, presence, 0/1/N", { skip }, () => {
  const swapped = renderWith([part(types("readout_line", "readout_head"), "readout"),
    part(types("overview_ships", "overview_head", "overview_others", "overview_rocks", "overview_note"), "overview")]);
  const base = BASE.grid_hostile.parts;
  const got = swapped.grid_hostile.parts;
  assert.notDeepEqual(got.grid_readout.text, base.grid_readout.text, "the line before the head changes the readout order");
  assert.equal(got.grid_readout.text[0].startsWith("Pilots see 2 hostiles"), true);
  assert.equal(got.grid_overview.text[0], "CREW SHIPS S / A / H", "the ships block comes first");
  assert.equal(got.grid_overview.text.some((word) => word.startsWith("On grid")), true, "the head is still drawn");
  const bare = renderWith([part(types("readout_line"), "readout"), part(types("overview_head", "overview_note"), "overview")]);
  assert.equal(bare.grid_hostile.parts.grid_readout.text.some((word) => word.includes("what the pilots see")), false, "no head block, no head");
  assert.equal(bare.grid_hostile.parts.grid_overview.text.includes("OTHERS, BY THREAT"), false, "no others block, no list");
  assert.equal(bare.grid_simulated.parts.grid_overview.text.some((word) => word.startsWith("Simulated.")), true, "1 block: the note stays");
  assert.deepEqual(renderWith([]).grid_empty, BASE.grid_empty, "an empty grid draws its empty words");
  assert.equal(BASE.grid_empty.parts.grid_overview.text.includes("Nothing else on grid"), true, "0 entities");
});

test("the layout drives the top bar and the forces rail: order, presence, 0/1/N", { skip }, () => {
  const base = BASE.combat_hostiles.parts;
  const bar = renderWith([part(types("topbar_zoom", "topbar_crumbs"), "topbar")]);
  assert.equal(bar.many.parts.topbar.text[0], "Universe", "the zoom switch before the crumbs changes the order");
  assert.equal(bar.many.parts.topbar.text.includes("System, squad or pilot"), false, "no search block, no search (the search needs the room the others leave)");
  const noSearch = renderWith([part(types("topbar_crumbs", "topbar_zoom"), "topbar")]);
  assert.equal(noSearch.many.parts.topbar.text.includes("System, squad or pilot"), false, "no topbar_search block, no search box");
  assert.equal(BASE.many.parts.topbar.text.includes("System, squad or pilot"), true);
  assert.equal(noSearch.grid_level.parts.topbar.text.includes("Simulated"), true, "the crumbs keep the grid chip");
  const rail = renderWith([part(types("roster_head", "roster_list"), "roster")]);
  const words = rail.combat_hostiles.parts.roster.text;
  assert.equal(words.includes("HOSTILES"), false, "no roster_hostiles block, no hostile list");
  assert.equal(words.includes("Draft op"), false, "no reserve block, no Draft op / Hire crew");
  assert.equal(words.includes("1-9"), false, "no foot block, no key hints");
  assert.equal(words.includes("Rock Op"), true, "the squads stay");
  assert.equal(rail.combat_hostiles.parts.roster.presses.length > 0, true, "squad rows stay pressable");
  const list = renderWith([part(types("roster_hostiles", "roster_list"), "roster")]);
  const listed = list.combat_hostiles.parts.roster.text;
  assert.equal(listed.indexOf("HOSTILES") < listed.indexOf("Rock Op"), true, "hostiles before the squads");
  assert.equal(base.roster.text.indexOf("HOSTILES") > base.roster.text.indexOf("Rock Op"), true);
  const alone = renderWith([part(types("roster_list"), "roster")]);
  assert.deepEqual(alone.empty.parts.roster.text, ["No crews or op squads yet. Call an op in LU Corp, or hire a crew."], "0 crews");
});

test("every order control sends exactly its call (press every control): card, op column, combat, drawer", { skip }, () => {
  const order = (serial, verb) => ["Order", { order: verb, serial }];
  const shipped = render(CLIENT);
  const miner = sent(shipped, "one_miner", "card");
  assert.deepEqual(miner, [
    ["Hold for a second to dismiss #1", [["Dismiss", { serial: 1 }]]],
    ["Escort me (E)", [order(1, "escort")]],
    ["Stand by (S)", [order(1, "standby")]],
    ["Go home (H)", [order(1, "home")]],
    ["Withdraw (W)", [order(1, "withdraw")]],
  ]);
  assert.deepEqual(sent(shipped, "op_squad", "card"), [
    ["Call more members to the op", [["ReinforceOp", { opID: "op1" }]]],
    ["Every squad of the op stands by", [order(3001, "standby"), order(3002, "standby")]],
    ["Recall the whole operation: every squad flies home", [order(3001, "home")]],
    ["Stand by (S)", [order(3001, "standby")]],
    ["Recall the whole operation (H): every squad flies home", [order(3001, "home")]],
  ]);
  const fleet = sent(shipped, "combat_op", "card").filter(([hint]) => hint.startsWith("The whole op flies"));
  assert.deepEqual(fleet.map(([, calls]) => calls[0][1].formation), ["doctrine", "line", "brawl"]);
  assert.equal(fleet.every(([, calls]) => calls.length === 1 && calls[0][0] === "FleetOrder" && calls[0][1].order === "formation"), true);
  assert.deepEqual(sent(shipped, "drawer_docked_many", "drawer"), [
    ["Hire Venture crew", [["Hire", { crewTypeID: "venture_crew" }]]],
    ["Hire Escort wing", [["Hire", { crewTypeID: "escort_crew" }]]],
    ["Hire Hauler crew", [["Hire", { crewTypeID: "hauler_crew" }]]],
  ]);
  assert.deepEqual(sent(shipped, "drawer_undocked", "drawer"), [], "not docked: no Hire sends anything");
  assert.deepEqual(sent(shipped, "drawer_docked_none", "drawer"), [], "0 catalog rows: nothing to hire");
  assert.deepEqual(shipped.drawer_undocked.parts.drawer.presses.map((press) => press.calls.length), [0], "only the close control is left");
});

test("the layout drives the command card and the hire drawer: order, presence, the same sends", { skip }, () => {
  const swapped = renderWith([part(types("card_side", "card_orders", "card_hulls", "card_meter", "card_head"), "card")]);
  const base = BASE.op_squad.parts.card;
  const got = swapped.op_squad.parts.card;
  assert.notDeepEqual(got.text, base.text, "the blocks in another order draw in another order");
  assert.deepEqual(got.text.slice().sort(), base.text.slice().sort(), "the same words");
  const key = (list) => JSON.stringify(list.map((press) => [press.hint, press.calls]).sort());
  assert.equal(key(got.presses), key(base.presses), "the same controls send the same calls");
  const noOrders = renderWith([part(types("card_head", "card_side"), "card")]);
  assert.equal(sent(noOrders, "one_miner", "card").some(([hint]) => hint.startsWith("Escort me")), false, "no card_orders, no order tiles");
  assert.equal(sent(noOrders, "one_miner", "card").some(([, calls]) => calls[0][0] === "Dismiss"), true, "the contract column stays");
  const noSide = renderWith([part(types("card_head", "card_meter", "card_hulls", "card_orders"), "card")]);
  assert.equal(sent(noSide, "op_squad", "card").some(([, calls]) => calls[0][0] === "ReinforceOp"), false, "no card_side, no op column");
  assert.equal(sent(noSide, "op_squad", "card").some(([hint]) => hint === "Stand by (S)"), true);
  const one = renderWith([part(types("card_head"), "card")]);
  assert.equal(one.one_miner.parts.card.presses.length > 0, true, "the head's camera buttons stay");
  const noList = renderWith([part(types("drawer_head"), "drawer")]);
  assert.deepEqual(sent(noList, "drawer_docked_many", "drawer"), [], "no drawer_list, no Hire");
  assert.deepEqual(noList.drawer_docked_many.parts.drawer.text.includes("Hire"), false);
  const listOnly = renderWith([part(types("drawer_list"), "drawer")]);
  assert.equal(sent(listOnly, "drawer_docked_many", "drawer").length, 3, "the rows alone still hire");
  assert.equal(listOnly.drawer_docked_many.parts.drawer.text.includes("Hire a crew"), false);
});

test("mutant: a changed Hire payload, or a Hire sent while undocked, turns the comparison red", { skip }, () => {
  const dir = copyClient((copy) => editFile(copy, "window.py", "owner.hire(crewTypeID))", "owner.hire('x'))"));
  try {
    assert.notDeepEqual(render(dir).drawer_docked_many, BASE.drawer_docked_many);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const open = copyClient((copy) => editFile(copy, "window.py", "                                 if docked else None,\n                                 hint='Hire %s'",
    "                                 if True else None,\n                                 hint='Hire %s'"));
  try {
    assert.notDeepEqual(render(open).drawer_undocked, BASE.drawer_undocked);
  } finally {
    fs.rmSync(open, { recursive: true, force: true });
  }
});

test("mutant: rolling back only LuUiLayoutError, or letting a layout repeat, turns the F1 / F2 rows red", { skip }, () => {
  const midDraw = Object.keys(PART_TYPES).map((tab) => {
    const kinds = PART_TYPES[tab];
    return part(kinds.map((kind, index) => (index === kinds.length - 1 ? { type: kind, when: "len()" } : { type: kind })), tab);
  });
  const narrow = copyClient((copy) => editFile(copy, "window.py", "                except Exception:\n                    # A layout can pass",
    "                except LuUiLayoutError:\n                    # A layout can pass"));
  try {
    let drawn = null;
    try {
      drawn = renderWith(midDraw, narrow);
    } catch (error) {
      drawn = null;
    }
    assert.notDeepEqual(drawn, BASE, "the old Compose lets the TypeError out: the record is not the built-in one");
  } finally {
    fs.rmSync(narrow, { recursive: true, force: true });
  }
  const open = copyClient((copy) => editFile(copy, "window.py", " and not hud_repeats(layout['blocks'])", ""));
  try {
    const rebind = [{ type: "drawer_head" }, { type: "repeat", in: "[1]", as: "docked", blocks: [{ type: "drawer_list" }] }];
    const got = renderWith([part(rebind, "drawer")], open);
    assert.equal(sent(got, "drawer_undocked", "drawer").length, 1, "without the repeat refusal a layout makes Hire live undocked");
  } finally {
    fs.rmSync(open, { recursive: true, force: true });
  }
});

test("mutant: a layer that ignores the layout files leaves the order rows red", { skip }, () => {
  const dir = copyClient((copy) => editFile(copy, "window.py",
    "layout = hud_layouts().get('command.%s' % part) if use_layout else None",
    "layout = None"));
  try {
    const swapped = renderWith([part(types("feed_rows", "feed_head", "feed_more"), "feed")], dir);
    assert.deepEqual(swapped.many.parts.feed.text, BASE.many.parts.feed.text, "the mutant draws the built-in order");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
