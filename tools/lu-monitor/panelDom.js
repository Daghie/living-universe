"use strict";
/**
 * A DOM stub for the panel's modules, and a loader that instantiates the whole
 * module graph fresh for each test.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/panelIndustry.test.js
 *
 * `app/*.js` run in a browser: they reach into `document` at import time to
 * register their listeners, and they hold their tab's state in module-level
 * `let`s. Both facts shape this file.
 *
 * The stub is exactly as deep as the panel reaches. Every node is created on
 * demand and remembers what was painted into it, which is what the assertions
 * read. Nothing here lays anything out -- there is no layout engine, and the
 * assertions are about what is drawn, not where it lands.
 *
 * The loader is `vm.SourceTextModule` rather than `import()` because Node caches
 * a module per process: a second `import("./app/industry.js")` hands back the
 * first test's `industryData`, and the tests would pass or fail depending on the
 * order they ran in. A vm module graph is built per call, so each test gets its
 * own panel -- the same isolation the single inline script used to get, now
 * across twelve files instead of one.
 *
 * The flag is the price. `vm.SourceTextModule` is still experimental in Node 24
 * and prints a warning; `server/package.json`'s `test:panel` passes it.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP_DIR = path.join(__dirname, "app");

function createFakeDocument() {
  const nodes = new Map();
  const listeners = new Map();
  const make = (id) => ({
    id,
    innerHTML: "",
    textContent: "",
    hidden: false,
    value: "",
    dataset: {},
    disabled: false,
    classList: {
      _on: new Set(),
      add(name) { this._on.add(name); },
      remove(name) { this._on.delete(name); },
      toggle(name, on) { if (on) this._on.add(name); else this._on.delete(name); },
      contains(name) { return this._on.has(name); },
    },
    style: {},
    addEventListener(type, handler) {
      const key = id + ":" + type;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(handler);
    },
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null; },
    // A child looked up by selector, created on demand and remembered, so a
    // second lookup of the same selector is the same node. shell.js writes the
    // crew count into `.count` inside #crewshead and nothing else in app/ uses
    // this, so the stub does not resolve selectors -- it hands back one node per
    // (parent, selector) pair, which is what an assertion needs to read what was
    // written there. `nodes` keys it as "<parent id> <selector>".
    querySelector(selector) {
      const key = id + " " + selector;
      if (!nodes.has(key)) nodes.set(key, make(key));
      return nodes.get(key);
    },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    focus() {},
    blur() {},
    getBoundingClientRect() {
      return { width: 1280, height: 720, top: 0, left: 0, right: 1280, bottom: 720 };
    },
    // The map views ask for a context only while drawing, and nothing here
    // draws. A canvas that answers null would be a lie the panel does not check,
    // so this simply is not reached.
    getContext() { return null; },
  });
  const document = {
    activeElement: null,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, make(id));
      return nodes.get(id);
    },
    querySelectorAll() { return []; },
    // Recorded under "document:<type>", so a test can fire the page's one
    // delegated link listener the way a click anywhere on the page would.
    addEventListener(type, handler) {
      const key = "document:" + type;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(handler);
    },
    createElement(tag) { return make("created:" + tag); },
  };
  document.body = document.getElementById("__body__");
  // core.js reads the poll interval off <html data-poll-ms>, which panel.js
  // substitutes at serve time. Left unsubstituted it is NaN and falls back to
  // the default, which is what a test wants: no interval it did not ask for.
  document.documentElement = document.getElementById("__html__");
  document.documentElement.dataset.pollMs = "__POLL_MS__";
  return { document, nodes, listeners };
}

// A `localStorage` that lives as long as the object does. Hand the same one to
// two mounts to test that something survives a reload.
function createFakeStorage(seed = {}) {
  const items = new Map(Object.entries(seed).map(([key, value]) => [key, String(value)]));
  return {
    getItem(key) { return items.has(key) ? items.get(key) : null; },
    setItem(key, value) { items.set(key, String(value)); },
    removeItem(key) { items.delete(key); },
    clear() { items.clear(); },
    key(index) { return Array.from(items.keys())[index] ?? null; },
    get length() { return items.size; },
  };
}

// A `location` whose hash can be set, as the page does when it opens an
// entity, and read back. `writes` is every hash assigned, in order.
function createFakeLocation(hash = "") {
  const location = {
    href: "http://127.0.0.1:8099/" + hash,
    writes: [],
  };
  let current = hash;
  Object.defineProperty(location, "hash", {
    enumerable: true,
    get() { return current; },
    set(value) {
      const text = String(value || "");
      current = text && !text.startsWith("#") ? "#" + text : text;
      location.writes.push(current);
      location.href = "http://127.0.0.1:8099/" + current;
    },
  });
  return location;
}

/**
 * Click the first `<type>:<id>` mention in `html` the way the page's one
 * delegated link listener sees it, and return the ref clicked. Throws when the
 * markup holds no such mention, which is the assertion a tab's test is making.
 */
function clickMention(listeners, html, type) {
  // The tab a mention opens on, when it names one, rides beside the ref.
  const match = new RegExp('data-ent="(' + type + ':[^"]+)"(?: data-ent-tab="([^"]+)")?').exec(String(html));
  if (!match) throw new Error("no " + type + " mention in: " + String(html).slice(0, 600));
  const unescape = (text) => text.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const ent = unescape(match[1]);
  const node = { dataset: match[2] ? { ent, entTab: unescape(match[2]) } : { ent }, textContent: "" };
  const handlers = listeners.get("document:click") || [];
  if (!handlers.length) throw new Error("the page registered no document click listener");
  for (const handler of handlers) {
    handler({ target: { closest: (selector) => (selector === "[data-ent]" ? node : null) }, preventDefault() {} });
  }
  return ent;
}

/**
 * Instantiate the panel's module graph in a fresh context.
 *
 * `entry` is a module name under app/ -- "main.js" for the whole page as the
 * browser loads it, or one tab's file to leave the rest of the graph loaded but
 * unbooted. Returns each module's namespace by name, so a test can reach the
 * state and render functions of the tab it is about.
 */
async function mountModules(entry, context) {
  vm.createContext(context);
  const built = new Map();

  const load = (specifier) => {
    const name = specifier.replace(/^\.\//, "");
    if (built.has(name)) return built.get(name);
    const source = fs.readFileSync(path.join(APP_DIR, name), "utf8");
    const module = new vm.SourceTextModule(source, {
      context,
      identifier: "app/" + name,
      initializeImportMeta(meta) { meta.url = "file:///app/" + name; },
    });
    built.set(name, module);
    return module;
  };

  const root = load(entry);
  await root.link((specifier) => load(specifier));
  await root.evaluate();

  const namespaces = {};
  for (const [name, module] of built) {
    namespaces[name.replace(/\.js$/, "")] = module.namespace;
  }
  return namespaces;
}

module.exports = {
  clickMention, createFakeDocument, createFakeLocation, createFakeStorage, mountModules,
};
