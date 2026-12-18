"use strict";

// 92-SIZE: the Corp window's page sources ride in a page chunk fetched on the first Corp window
// open (luCommand service GetClientPage), not in the login module, so the login module keeps
// room for later pages (P4d/e, P5). Rows: the login module is under its 200,000-byte budget and
// carries no Corp page code; the chunk carries the page code under the 262,144-byte cap and keeps
// the theme and layout lines ahead of it; the page name is a fixed server-side key, never a path;
// and the service serves the chunk only to a client at this server's version.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const src = path.join(__dirname, "..", "src");
const BaseService = require(path.join(src, "services", "baseService"));
const luCommand = require(path.join(src, "_secondary", "luCommand", "server"));
const { createLuCommandService, VERSION } = require(path.join(src, "_secondary", "luCommand", "luCommandService"));

const CLIENT = path.join(src, "_secondary", "luCommand", "client");
const source64 = (text) => zlib.deflateSync(Buffer.from(text, "utf8"), { level: 9 }).toString("base64").length;
const inflate = (text) => zlib.inflateSync(Buffer.from(text, "base64")).toString("utf8");

function serviceWith(readClientPage) {
  return createLuCommandService({
    BaseService,
    readClientPage,
    getConfig: () => ({}),
  });
}

test("the login module carries no Corp page code", () => {
  const source = luCommand.readClientSource();
  assert.equal(source.includes("def make_corp_window("), false, "the Corp window is not in the login module");
  assert.equal(source.includes("class CorpView("), false, "the Corp window's view is not in the login module");
  assert.equal(source.includes("LU_UI_PAGE_COMPONENTS.update("), false, "no page components are registered at login");
  assert.ok(source.includes("make_lazy_corp_window("), "the lazy loader is in the login module");
  assert.ok(source.includes('LU_CORP_WINDOW_MODE = "tokeiito"'), "the loader knows the Corp window mode");
});

test("the login module stays under its 200,000-byte budget as sent", () => {
  // The size the checklist tracks: stripPython + deflate 9 + base64, the module source the
  // client fetches right after login. Base (the union merge) is 244,8xx here.
  const size = source64(luCommand.readClientSource());
  assert.ok(size <= 200000, `the luCommand login module is ${size} bytes as sent, over its 200,000-byte budget`);
});

test("P5b: the HUD layouts and block registry grow the login module by at most 4,000 bytes", () => {
  // 129,056 as sent is the login module at the P4d merge (e90d94798), before any HUD part moved to a layout.
  const BASE_SIZE = 129056;
  const size = source64(luCommand.readClientSource());
  const growth = size - BASE_SIZE;
  assert.ok(growth > 0, `the module is ${size}, not larger than the P4d base: the base number is stale or the layouts are missing`);
  assert.ok(growth <= 4000, `the login module grew by ${growth} bytes (${size} as sent), over the 4,000-byte allowance`);
  assert.ok(luCommand.readClientSource().includes("LU_UI_COMMAND_LAYOUTS_JSON"), "the HUD layouts are what grew it");
});

test("the Corp page chunk carries the window and its page components under the 262,144-byte cap", () => {
  const chunk = luCommand.readClientPageSource("corp");
  assert.ok(chunk.source64.length > 1000, "the chunk is not empty");
  assert.ok(chunk.source64.length <= 262144, `the Corp page chunk is ${chunk.source64.length} bytes, over the cap`);
  assert.equal(chunk.version, VERSION);
  assert.match(chunk.sha, /^[0-9a-f]{64}$/);
  assert.ok(chunk.text.includes("def make_corp_window("), "the Corp window is in the chunk");
  assert.ok(chunk.text.includes("lu_ui_ore_text("), "the page components are in the chunk");
});

test("the chunk keeps the theme and layout lines ahead of the page code", () => {
  const chunk = luCommand.readClientPageSource("corp").text;
  const themeAt = chunk.indexOf("LU_UI_THEME_JSON = ");
  const layoutsAt = chunk.indexOf("LU_UI_LAYOUTS_JSON = ");
  const firstPageDef = chunk.indexOf("def lu_ui_ore_text(");
  const windowAt = chunk.indexOf("def make_corp_window(");
  assert.ok(themeAt === 0, "the theme line is first");
  assert.ok(layoutsAt > themeAt, "the layout line follows the theme");
  assert.ok(firstPageDef > layoutsAt, "the page components follow the layout line");
  assert.ok(windowAt > firstPageDef, "the Corp window follows its page components");
});

test("the page name is a fixed server-side key, never a path", () => {
  const chunk = luCommand.readClientPageSource("corp");
  assert.ok(chunk.text.includes("def make_corp_window("));
  for (const page of ["../corpWindow.py", "/etc/passwd", "corp/../corp", "corp.json", "", " corp", "CORP"]) {
    assert.throws(() => luCommand.readClientPageSource(page), /unknown client page/, JSON.stringify(page));
  }
});

test("the service serves the chunk to a client at this server's version", () => {
  const service = serviceWith(luCommand.readClientPageSource);
  const reply = JSON.parse(service.Handle_GetClientPage(
    [JSON.stringify({ page: "corp", version: VERSION })], { characterID: 90000001 }));
  assert.equal(reply.success, true, reply.message);
  assert.equal(reply.ok, true);
  assert.equal(reply.page, "corp");
  assert.equal(reply.version, VERSION);
  const chunk = luCommand.readClientPageSource("corp");
  assert.equal(reply.sha, chunk.sha);
  assert.equal(inflate(reply.source64), chunk.text);
});

test("the service refuses a client at another version instead of mixing page code", () => {
  const service = serviceWith(luCommand.readClientPageSource);
  const reply = JSON.parse(service.Handle_GetClientPage(
    [JSON.stringify({ page: "corp", version: "0.0.0-other" })], { characterID: 90000001 }));
  assert.equal(reply.success, false);
  assert.match(reply.message, /STALE_CLIENT_CODE/);
});

test("the service refuses an unknown page and a server with no page reader", () => {
  const service = serviceWith(luCommand.readClientPageSource);
  for (const page of ["", "other", "../corpWindow.py"]) {
    const reply = JSON.parse(service.Handle_GetClientPage(
      [JSON.stringify({ page, version: VERSION })], { characterID: 90000001 }));
    assert.equal(reply.success, false, JSON.stringify(page));
  }
  const bare = serviceWith(null);
  const reply = JSON.parse(bare.Handle_GetClientPage(
    [JSON.stringify({ page: "corp", version: VERSION })], { characterID: 90000001 }));
  assert.equal(reply.success, false);
  assert.match(reply.message, /not served/);
});

test("the chunk is read from the two named page files only", () => {
  const { stripPython } = require(path.join(src, "_secondary", "clientDelivery", "clientPythonSource"));
  const chunk = luCommand.readClientPageSource("corp");
  const pages = stripPython(fs.readFileSync(path.join(CLIENT, "lu_ui_pages.py"), "utf8"));
  const window = stripPython(fs.readFileSync(path.join(CLIENT, "corpWindow.py"), "utf8"));
  assert.ok(chunk.text.includes(pages), "the page components file is in the chunk");
  assert.ok(chunk.text.endsWith(window), "the Corp window file closes the chunk");
  assert.equal(chunk.text.includes("make_lazy_corp_window"), false, "the login module's loader is not in the chunk");
});
