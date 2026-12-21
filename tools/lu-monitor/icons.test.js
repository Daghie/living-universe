/**
 * Tests for the fitting view's art loader.
 *
 *   npm --prefix server run test:panel      # with the rest of the panel suite
 *   node --test tools/lu-monitor/icons.test.js
 *
 * Every case runs against a scratch cache and a scratch ResFiles tree, so this
 * needs neither the 47 GB EVE client nor the SDE, and passes on a machine that
 * has never had either. What it proves is the part that is ours: that an absent
 * client cache is a feature switched off rather than a panel that fails, that a
 * relative path out of the cache cannot leave ResFiles, and that a resfile's
 * content type comes from its bytes -- the files carry no extension.
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { test } = require("node:test");

const { IconBook, resolveClientRoot, sniffContentType } = require("./icons.js");

const check = test;

// A PNG and a JPEG, down to the magic bytes sniffContentType reads. Nothing
// decodes these, so eight bytes of header and a byte of body is a whole file.
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png"),
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg"),
]);

/**
 * A scratch client cache and an icons.json pointing at it.
 *
 * The layout mirrors the real one exactly -- <root>/ResFiles/<2 hex>/<hash> and
 * <root>/tq/ -- because the two-character shard directory is the part
 * resolveFile's containment check has to survive.
 */
function makeCache({ withClient = true, withIcons = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-icons-"));
  const clientRoot = path.join(root, "EVE Online - 3396210");
  if (withClient) {
    fs.mkdirSync(path.join(clientRoot, "ResFiles", "ae"), { recursive: true });
    fs.mkdirSync(path.join(clientRoot, "tq"), { recursive: true });
    fs.writeFileSync(path.join(clientRoot, "ResFiles", "ae", "icon"), PNG_BYTES);
    fs.writeFileSync(path.join(clientRoot, "ResFiles", "ae", "render"), JPEG_BYTES);
    fs.writeFileSync(path.join(clientRoot, "ResFiles", "ae", "frame"), PNG_BYTES);
    fs.writeFileSync(path.join(clientRoot, "tq", "resfileindex.txt"), "");
  }
  // Something outside ResFiles for the traversal case to aim at.
  fs.writeFileSync(path.join(root, "secret.txt"), "not yours");

  const cachePath = path.join(root, "icons.json");
  if (withIcons) {
    fs.writeFileSync(cachePath, JSON.stringify({
      generatedAtMs: 1_700_000_000_000,
      clientBuild: "3396210",
      clientRoot,
      icon: { 587: "ae/icon", 2977: "ae/icon" },
      render: { 587: "ae/render" },
      chrome: { "fitting/moduleframe": "ae/frame" },
    }), "utf8");
  }
  return { root, clientRoot, cachePath };
}

// ---- the two halves, and what each one being absent means ----

check("a cache and a client cache together are the feature switched on", () => {
  const { clientRoot, cachePath } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.available, true);
  assert.strictEqual(art.problem, null);
  assert.strictEqual(art.clientBuild, "3396210");
  assert.match(art.describe(), /2 icons from /);
});

check("no icons.json is a feature off, named, rather than a failure", () => {
  const { clientRoot, cachePath } = makeCache({ withIcons: false });
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.available, false);
  assert.match(art.problem, /build_icons\.js/);
  // Every accessor still answers, because the page calls them before it knows.
  assert.strictEqual(art.iconFileForType(587), null);
  assert.strictEqual(art.renderFileForType(587), null);
  assert.strictEqual(art.chromeFile("fitting/moduleframe"), null);
  assert.deepStrictEqual(art.chromeNames(), []);
});

check("a built cache whose client cache has gone says which half is missing", () => {
  const { root, cachePath } = makeCache({ withClient: false });
  // Nothing on this machine may answer as a client cache, or the fallback hints
  // would find a real one and the case would prove nothing.
  const art = IconBook.load(cachePath, { clientRoot: path.join(root, "nowhere") });
  if (art.available) return; // this machine has a real client cache at a hint path
  assert.match(art.problem, /shared cache it names is not/);
});

check("unreadable JSON is reported as itself, not as an absent cache", () => {
  const { clientRoot, cachePath } = makeCache();
  fs.writeFileSync(cachePath, "{ this is not json", "utf8");
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.available, false);
  assert.match(art.problem, /could not be read/);
});

// ---- resolving a type to a file ----

check("a ship resolves to both an icon and a render; a module to an icon only", () => {
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.iconFileForType(587), path.join(clientRoot, "ResFiles", "ae", "icon"));
  assert.strictEqual(art.renderFileForType(587), path.join(clientRoot, "ResFiles", "ae", "render"));
  assert.strictEqual(art.renderFileForType(2977), null,
    "a gun has no 512 px render, and the ring falls back to its icon");
});

check("a type with no art at all is null rather than a guess", () => {
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.iconFileForType(999999), null);
  assert.strictEqual(art.iconFileForType(0), null);
  assert.strictEqual(art.iconFileForType("not a number"), null);
});

check("chrome is addressed by name, and the names are listable", () => {
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.chromeFile("fitting/moduleframe"),
    path.join(clientRoot, "ResFiles", "ae", "frame"));
  assert.strictEqual(art.chromeFile("fitting/notinthisbuild"), null);
  assert.deepStrictEqual(art.chromeNames(), ["fitting/moduleframe"]);
});

// ---- the containment check ----
// These paths come out of a generated file but reach the filesystem in answer
// to a URL. That makes them untrusted however they got there.

check("a relative path cannot climb out of ResFiles", () => {
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  for (const attempt of [
    "../secret.txt",
    "../../secret.txt",
    "ae/../../secret.txt",
    "..\\secret.txt",
  ]) {
    assert.strictEqual(art.resolveFile(attempt), null, `${attempt} must not resolve`);
  }
});

check("an absolute path in the cache is refused too", () => {
  const { root, cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.resolveFile(path.join(root, "secret.txt")), null);
});

check("a sibling directory sharing the ResFiles prefix is not inside it", () => {
  // "ResFilesOther" starts with "ResFiles"; a prefix check without the
  // separator would let it through.
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  assert.strictEqual(art.resolveFile("../ResFilesOther/icon"), null);
});

// ---- reading the bytes ----

check("the content type comes from the bytes, because the files have no extension", () => {
  assert.strictEqual(sniffContentType(PNG_BYTES), "image/png");
  assert.strictEqual(sniffContentType(JPEG_BYTES), "image/jpeg");
  assert.strictEqual(sniffContentType(Buffer.from("nonsense")), "application/octet-stream");
  assert.strictEqual(sniffContentType(Buffer.alloc(0)), "application/octet-stream");
});

check("a read returns the bytes and their type together", () => {
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  const icon = art.read(art.iconFileForType(587));
  assert.strictEqual(icon.contentType, "image/png");
  assert.deepStrictEqual(icon.bytes, PNG_BYTES);
  assert.strictEqual(art.read(art.renderFileForType(587)).contentType, "image/jpeg");
});

check("a cache entry whose file has gone is a 404, not a crash", () => {
  // A client build that moved on: the cache still names a resfile the update
  // deleted. One missing icon, not a broken panel.
  const { cachePath, clientRoot } = makeCache();
  const art = IconBook.load(cachePath, { clientRoot });
  const file = art.iconFileForType(587);
  fs.unlinkSync(file);
  assert.strictEqual(art.read(file), null);
  assert.strictEqual(art.read(null), null);
});

// ---- finding the client ----

check("both spellings of the client path are accepted", () => {
  const { clientRoot } = makeCache();
  // --client is usually given the cache root; EVEJS_CLIENT_PATH, which the
  // launcher already sets, points one level deeper at <root>\tq.
  assert.strictEqual(resolveClientRoot(clientRoot), clientRoot);
  assert.strictEqual(resolveClientRoot(path.join(clientRoot, "tq")), clientRoot);
});

check("the cache's own record of where it was built is used before the hints", () => {
  const { clientRoot } = makeCache();
  assert.strictEqual(resolveClientRoot(null, clientRoot), clientRoot);
});

check("an explicit path beats the cache's record", () => {
  const first = makeCache();
  const second = makeCache();
  assert.strictEqual(
    resolveClientRoot(second.clientRoot, first.clientRoot), second.clientRoot,
  );
});

check("an icon book made with no arguments reads the default cache", () => {
  // The EveJS Launcher starts the panel itself and makes its book this way.
  assert.deepEqual(new IconBook(), IconBook.load());
});
