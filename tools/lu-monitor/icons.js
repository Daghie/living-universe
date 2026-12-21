"use strict";
// Serve the client's own art to the fitting view.
//
// Reads the cache produced by build_icons.js, which has already done the four
// lookups that turn a typeID into a file: iconID or graphicID, the SDE's icon
// and graphic tables, and the client's resfileindex. What is left at runtime is
// a map lookup and a read stream.
//
// Nothing here parses the SDE and nothing here reaches the internet. Two things
// have to be present for an icon to appear -- the cache, and the client shared
// cache it names -- and either being absent is a normal state, not an error:
// the fitting page falls back to text, exactly as it looked before there was
// any art. That is why every method here answers null rather than raising, and
// why `describe()` exists to say which of the two is missing.
//
// Paths out of the cache are never trusted to stay inside ResFiles. They come
// from a file this tree generated, but the panel serves them in response to a
// URL, and a cache built from a doctored resfileindex must not become a way to
// read C:\Windows. resolveFile() checks containment on every call.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_CACHE = path.join(__dirname, "icons.json");

// Same hints and the same EVEJS_CLIENT_PATH spelling build_icons.js accepts, so
// a machine that configured its client once is configured for both.
const CLIENT_PATH_HINTS = [
  "G:\\Eve-SP-Lab\\client\\EVE Online - 3396210",
  "C:\\EVE\\SharedCache",
];

// The resfiles carry no extension, so the content type comes from the magic
// bytes. There are only two: the UI icons are PNG, the 512 ship renders JPEG.
function sniffContentType(bytes) {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  return "application/octet-stream";
}

function asInt(value, fallback = 0) {
  const number = parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

/**
 * The client shared cache root, or null.
 *
 * Order is deliberate: an explicit --client beats the cache's own record of
 * where it was built, which beats the launcher's environment variable, which
 * beats the stock install location. The cache's record is high in that list
 * because it is the one answer known to have worked.
 */
function resolveClientRoot(explicit, recorded = null) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (recorded) candidates.push(recorded);
  const fromEnvironment = String(process.env.EVEJS_CLIENT_PATH || "").trim();
  if (fromEnvironment) candidates.push(fromEnvironment);
  candidates.push(...CLIENT_PATH_HINTS);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    // EVEJS_CLIENT_PATH points at <root>\tq; --client usually at <root>.
    for (const root of [resolved, path.dirname(resolved)]) {
      try {
        if (fs.statSync(path.join(root, "ResFiles")).isDirectory()) return root;
      } catch (_error) { /* not this one */ }
    }
  }
  return null;
}

class IconBook {
  constructor({
    icon = null,
    render = null,
    groupIcon = null,
    chrome = null,
    clientRoot = null,
    generatedAtMs = 0,
    clientBuild = null,
    source = null,
    problem = null,
  } = {}) {
    // The EveJS Launcher starts the panel itself and passes `new IconBook()`. Read
    // the cache then too, or its Monitor has no pictures even with icons.json built.
    if (arguments.length === 0) return IconBook.load();
    this._icon = icon || {};
    this._render = render || {};
    this._groupIcon = groupIcon || {};
    this._chrome = chrome || {};
    this.clientRoot = clientRoot;
    this.resFilesRoot = clientRoot ? path.join(clientRoot, "ResFiles") : null;
    this.generatedAtMs = generatedAtMs;
    this.clientBuild = clientBuild;
    this.source = source;
    this.problem = problem;
    // Art is only servable when both halves are present. The page asks this
    // once and draws text instead of a ring's worth of broken images.
    this.available = Boolean(this.resFilesRoot && Object.keys(this._icon).length > 0);
  }

  static load(cachePath = DEFAULT_CACHE, { clientRoot = null } = {}) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch (error) {
      return new IconBook({
        source: null,
        clientRoot: resolveClientRoot(clientRoot),
        problem: error.code === "ENOENT"
          ? "No icons.json. Build it with: node build_icons.js icons.json"
          : `icons.json could not be read: ${error.message}`,
      });
    }
    const root = resolveClientRoot(clientRoot, payload.clientRoot);
    return new IconBook({
      icon: payload.icon || {},
      render: payload.render || {},
      groupIcon: payload.groupIcon || {},
      chrome: payload.chrome || {},
      clientRoot: root,
      generatedAtMs: payload.generatedAtMs || 0,
      clientBuild: payload.clientBuild || null,
      source: cachePath,
      problem: root
        ? null
        : "icons.json is built, but the EVE client shared cache it names is not " +
          "there. Set EVEJS_CLIENT_PATH or pass --client.",
    });
  }

  // One line for the startup banner and for the page's own diagnostics.
  describe() {
    if (this.available) {
      return `${Object.keys(this._icon).length} icons from ${this.resFilesRoot}`;
    }
    return this.problem || "icons are off";
  }

  /**
   * A ResFiles-relative path to an absolute file, or null.
   *
   * The containment check is the whole point: a relative path is data, and data
   * that reaches the filesystem in response to an HTTP request is a traversal
   * unless something proves otherwise.
   */
  resolveFile(relativePath) {
    if (!this.resFilesRoot || !relativePath) return null;
    // Cache entries can be generated on Windows and consumed on Linux (or
    // vice versa). Treat both separators as path separators before the
    // platform resolver checks containment; otherwise POSIX would regard
    // `..\\secret.txt` as an ordinary filename and the traversal guard would
    // silently accept it.
    const portablePath = String(relativePath).replace(/[\\/]+/g, path.sep);
    const absolute = path.resolve(this.resFilesRoot, portablePath);
    const prefix = this.resFilesRoot.endsWith(path.sep)
      ? this.resFilesRoot
      : this.resFilesRoot + path.sep;
    if (!absolute.startsWith(prefix)) return null;
    return absolute;
  }

  // The 64px icon for any type: a module, a charge, an ore, or a hull.
  iconFileForType(typeID) {
    return this.resolveFile(this._icon[String(asInt(typeID))]);
  }

  // The 64px picture of a market group, by the group's iconID (the little icons beside the Browse list).
  iconFileForGroupIcon(iconID) {
    return this.resolveFile(this._groupIcon[String(asInt(iconID))]);
  }

  // The 512px render for a hull. Null for everything that is not a ship, which
  // is what makes the ring fall back to the small icon in the middle.
  renderFileForType(typeID) {
    return this.resolveFile(this._render[String(asInt(typeID))]);
  }

  // A named fitting-window or ship-UI texture, e.g. "fitting/slotactive".
  chromeFile(name) {
    return this.resolveFile(this._chrome[String(name || "")]);
  }

  // Which chrome textures this cache has, for the page to check before drawing.
  chromeNames() {
    return Object.keys(this._chrome).sort();
  }

  /**
   * The bytes and their content type, or null when the file is not there.
   *
   * Read whole rather than streamed: the largest of these is a 40 KB JPEG, and
   * a Buffer is what lets the caller set Content-Length and cache headers
   * without a second stat.
   */
  read(absolutePath) {
    if (!absolutePath) return null;
    let bytes;
    try {
      bytes = fs.readFileSync(absolutePath);
    } catch (_error) {
      // A cache entry whose file is gone is a client build that moved on, not
      // a fault worth a 500.
      return null;
    }
    return { bytes, contentType: sniffContentType(bytes) };
  }
}

module.exports = { IconBook, DEFAULT_CACHE, resolveClientRoot, sniffContentType };
