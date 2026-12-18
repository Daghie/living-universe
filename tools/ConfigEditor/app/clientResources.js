"use strict";

// Read-only access to the user's EVE client resources (fonts, textures, icons,
// ship renders, video). The client stores every file under ResFiles/ by hash;
// resfileindex.txt maps each res: path to its hashed file.

const fs = require("fs");
const path = require("path");

const CONTENT_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webm": "video/webm",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
};

// Hull renders live in each ship's icon folder, named by graphic ID:
// res:/dx9/model/ship/caldari/frigate/cf1/icons/38_512.jpg
const RENDER_PATTERN = /^res:\/dx9\/model\/.+\/icons\/(\d+)_(64|128|512)\.(png|jpg)$/;

class ClientResources {
  constructor(clientPath) {
    this.clientPath = clientPath ? path.resolve(clientPath) : null;
    this.indexPath = this.clientPath ? path.join(this.clientPath, "resfileindex.txt") : null;
    this.filesRoot = this.clientPath ? path.join(path.dirname(this.clientPath), "ResFiles") : null;
    this.files = null;
    this.renders = null;
    this.typeIcons = {};
    this.typeGraphics = {};
  }

  get available() {
    return Boolean(this.indexPath && fs.existsSync(this.indexPath) && fs.existsSync(this.filesRoot));
  }

  describe() {
    return {
      configured: Boolean(this.clientPath),
      available: this.available,
      clientPath: this.clientPath,
      renderCount: this.renders ? this.renders.size : 0,
      iconCount: Object.keys(this.typeIcons).length,
    };
  }

  load() {
    if (this.files || !this.available) return this;
    const files = new Map();
    const renders = new Map();
    const text = fs.readFileSync(this.indexPath, "utf8");
    let start = 0;
    while (start < text.length) {
      let end = text.indexOf("\n", start);
      if (end === -1) end = text.length;
      const line = text.slice(start, end).replace(/\r$/, "");
      start = end + 1;
      const first = line.indexOf(",");
      if (first <= 0) continue;
      const second = line.indexOf(",", first + 1);
      const resPath = line.slice(0, first);
      files.set(resPath, line.slice(first + 1, second === -1 ? undefined : second));
      const render = RENDER_PATTERN.exec(resPath);
      if (render) {
        const id = Number(render[1]);
        const entry = renders.get(id) || {};
        entry[render[2]] = resPath;
        renders.set(id, entry);
      }
    }
    this.files = files;
    this.renders = renders;
    return this;
  }

  setTypeData({ icons, graphics } = {}) {
    this.typeIcons = icons && typeof icons === "object" ? icons : {};
    this.typeGraphics = graphics && typeof graphics === "object" ? graphics : {};
  }

  // Absolute file for a res: path, or null. Only indexed paths resolve, so a
  // request can never reach outside ResFiles.
  resolve(resPath) {
    this.load();
    if (!this.files) return null;
    const hashed = this.files.get(String(resPath).toLowerCase());
    if (!hashed) return null;
    const filePath = path.join(this.filesRoot, ...hashed.split("/"));
    return fs.existsSync(filePath) ? filePath : null;
  }

  renderFor(typeID) {
    this.load();
    if (!this.renders) return null;
    // Only types known to have hull art get a render; a type ID is never used
    // as a render name, because render files are named by graphic ID and the
    // two number spaces overlap (a skill's type ID can equal a ship's graphic ID).
    const graphicID = this.typeGraphics[typeID];
    return graphicID != null ? this.renders.get(Number(graphicID)) || null : null;
  }

  // Best res: path for a type at a requested size: the hull render when the
  // client has one, otherwise the inventory icon.
  typeImage(typeID, size = 64) {
    const render = this.renderFor(typeID);
    if (render) {
      const order = size > 128 ? ["512", "128", "64"] : size > 64 ? ["128", "512", "64"] : ["64", "128", "512"];
      for (const candidate of order) {
        if (render[candidate]) return render[candidate];
      }
    }
    return this.typeIcons[typeID] || null;
  }

  static contentType(resPath) {
    return CONTENT_TYPES[path.extname(String(resPath)).toLowerCase()] || "application/octet-stream";
  }
}

module.exports = { ClientResources };
