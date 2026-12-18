"use strict";

// What `Handle_` methods each service actually has, read out of the source tree.
//
// WHY THIS IS STATIC RATHER THAN A REQUIRE
//
// The obvious way to answer "does invbroker have a Handle_StackAll" is to load
// the service and look at its prototype. `coreServiceLoaderTree.test.js` does
// exactly that and costs 6.6 s, needs the isolated game store and the generated
// static item registry, and skips entirely in a bare checkout -- which is why it
// sits in the world lane. A check that only runs before a merge is not the check
// the web-call table wanted; the table is edited pair by pair, and the answer has
// to come back on the save.
//
// So this reads the files. It costs about 40 ms, needs no world, and cannot be
// made to execute anything by a file it scans.
//
// WHAT IT UNDERSTANDS, AND WHAT THAT COSTS
//
// A service is a class extending BaseService whose constructor names it. The tree
// names services four ways, all of which are here because all four are in it:
//
//   super("account")                                  the ordinary case
//   constructor(serviceName = "achievementTrackerMgr") a default parameter
//   this._name = "skillHandler"                        an override after super()
//   module.exports = require("./x")                    an entry file that re-exports
//
// Handlers are inherited: `SkillHandlerService extends SkillMgrService` has every
// `Handle_` its parent declares and adds none of its own. Bases are resolved by
// class name across the whole tree, so a base living in a non-`Service.js` file is
// still found.
//
// Since 0.12.9 it also understands one prototype-attachment shape, because
// invbroker now uses it -- see `attachedHandlers`. Any other way of attaching a
// handler at runtime is still unread, and such a pair reports as missing: a
// false red, which is the failure direction to prefer over a false green, and
// `assertIndexIsPlausible` below fails loudly rather than quietly resolving
// nothing if the shapes above stop matching wholesale.

const fs = require("node:fs");
const path = require("node:path");

const { readCode } = require(path.join(__dirname, "sourceText"));

const SRC_DIR = path.join(__dirname, "..", "..", "src");
const SERVICES_DIR = path.join(SRC_DIR, "services");

// 0.12.9 moved the abyssal manager out of services/ into a tree of its own, so a
// scan rooted at services/ answered "no such service" for every abyssalMgr pair.
// Roots rather than all of src/: this walks every file it is given, and the rest
// of src/ is an order of magnitude larger with no services in it.
const SCAN_DIRS = [SERVICES_DIR, path.join(SRC_DIR, "abyssal")];

// Floors, not counts. The tree grows; a test that has to be edited whenever a
// service is added stops being read. These exist to catch the scanner matching
// nothing, which would turn every reconciliation below into a silent pass.
const MINIMUM_SERVICES = 195;
const MINIMUM_HANDLERS = 1_400;

function javascriptFilesUnder(directory, found = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) javascriptFilesUnder(full, found);
    else if (entry.isFile() && entry.name.endsWith(".js")) found.push(full);
  }
  return found;
}

// The body of the class whose `{` is at `openIndex`, by brace matching. Comments
// and string bodies are already blanked, so a brace inside either cannot throw
// the count off.
function braceMatchedBody(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, index + 1);
    }
  }
  return text.slice(openIndex);
}

function matchAll(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

// Handlers a file puts on some class's prototype from modules beside it:
//
//   function attachInvBrokerMethods(methods) {
//     for (const [name, method] of Object.entries(methods)) {
//       Object.defineProperty(InvBrokerService.prototype, name, { ... });
//   attachInvBrokerMethods(require(path.join(__dirname, "./invBroker/trash")));
//
// 0.12.9 split invbroker's trash, packaging, fitting, secure-container,
// corporation-delivery and planetary pairs out of the class body this way. They
// are as much the service's methods as the ones declared inline, so they belong
// in the same set -- but only through a named attach helper that is demonstrably
// writing to a prototype, so an ordinary `require` of a sibling cannot smuggle
// names in.
function attachedHandlers(source, file) {
  const byClass = new Map();
  const attachHelper =
    /\bfunction\s+([A-Za-z0-9_$]+)\s*\([A-Za-z0-9_$]+\)\s*\{/g;
  let match;
  while ((match = attachHelper.exec(source)) !== null) {
    const body = braceMatchedBody(source, attachHelper.lastIndex - 1);
    const target = /Object\.defineProperty\(\s*([A-Za-z0-9_$]+)\.prototype\s*,/.exec(body);
    if (!target) continue;
    const helperName = match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const call = new RegExp(
      `\\b${helperName}\\(\\s*require\\([^)]*?["']([^"']+)["']\\s*\\)\\s*\\)`,
      "g",
    );
    for (const relative of matchAll(source, call)) {
      const resolved = path.resolve(path.dirname(file), `${relative}.js`);
      if (!fs.existsSync(resolved)) continue;
      const handlers = byClass.get(target[1]) || new Set();
      for (const name of matchAll(
        readCode(resolved, { keepStrings: true }),
        /\bHandle_([A-Za-z0-9_$]+)\s*[(=]/g,
      )) handlers.add(name);
      byClass.set(target[1], handlers);
    }
  }
  return byClass;
}

function readClasses() {
  const classes = new Map();
  const files = SCAN_DIRS
    .filter((directory) => fs.existsSync(directory))
    .flatMap((directory) => javascriptFilesUnder(directory));
  const attachedByClass = new Map();
  for (const file of files) {
    // Strings are kept because a service's name is one; comments go because a
    // `Handle_Something` named in a comment is documentation, not a method.
    const source = readCode(file, { keepStrings: true });
    const declaration = /\bclass\s+([A-Za-z0-9_$]+)(?:\s+extends\s+([A-Za-z0-9_$.]+))?\s*\{/g;
    let match;
    while ((match = declaration.exec(source)) !== null) {
      const body = braceMatchedBody(source, declaration.lastIndex - 1);
      const names = [
        ...matchAll(body, /\bsuper\(\s*["']([A-Za-z0-9_.]+)["']/g),
        ...matchAll(body, /constructor\s*\(\s*[A-Za-z0-9_$]+\s*=\s*["']([A-Za-z0-9_.]+)["']/g),
        ...matchAll(body, /\bthis\._?name\s*=\s*["']([A-Za-z0-9_.]+)["']/g),
      ];
      classes.set(match[1], {
        file,
        // `Foo.Bar` bases resolve on the trailing name, which is what a class
        // reached through a namespace import is called where it is declared.
        base: match[2] ? match[2].split(".").pop() : null,
        serviceNames: [...new Set(names)],
        handlers: new Set(matchAll(body, /\bHandle_([A-Za-z0-9_$]+)\s*[(=]/g)),
      });
    }
    for (const [className, handlers] of attachedHandlers(source, file)) {
      const merged = attachedByClass.get(className) || new Set();
      for (const handler of handlers) merged.add(handler);
      attachedByClass.set(className, merged);
    }
  }
  // After the sweep, because the attaching file need not be the declaring one.
  for (const [className, handlers] of attachedByClass) {
    const declared = classes.get(className);
    if (!declared) continue;
    for (const handler of handlers) declared.handlers.add(handler);
  }
  return classes;
}

function inheritedHandlers(classes, className, seen = new Set()) {
  const declared = classes.get(className);
  if (!declared || seen.has(className)) return new Set();
  seen.add(className);
  const handlers = new Set(declared.handlers);
  for (const handler of inheritedHandlers(classes, declared.base, seen)) handlers.add(handler);
  return handlers;
}

/**
 * `{ handlersByService, classes }` -- a Map of service name to the Set of method
 * names that service answers, own and inherited.
 */
function buildServiceHandlerIndex() {
  const classes = readClasses();
  const handlersByService = new Map();
  for (const [className, declared] of classes) {
    for (const serviceName of declared.serviceNames) {
      const handlers = handlersByService.get(serviceName) || new Set();
      for (const handler of inheritedHandlers(classes, className)) handlers.add(handler);
      handlersByService.set(serviceName, handlers);
    }
  }
  return { handlersByService, classes };
}

// A scanner that stopped matching would report every service as having no
// handlers, and "no handlers" and "the handler is gone" are the same answer to
// every question below. Assert the shape of the index before trusting it.
function assertIndexIsPlausible(assert, index) {
  const handlerCount = [...index.handlersByService.values()]
    .reduce((total, handlers) => total + handlers.size, 0);
  assert.ok(
    index.handlersByService.size >= MINIMUM_SERVICES,
    `the service scan found only ${index.handlersByService.size} named services; `
    + `it has stopped recognising how this tree names them`,
  );
  assert.ok(
    handlerCount >= MINIMUM_HANDLERS,
    `the service scan found only ${handlerCount} Handle_ methods; `
    + `it has stopped recognising how this tree declares them`,
  );
  return { services: index.handlersByService.size, handlers: handlerCount };
}

module.exports = {
  buildServiceHandlerIndex,
  assertIndexIsPlausible,
  SCAN_DIRS,
  SERVICES_DIR,
  MINIMUM_SERVICES,
  MINIMUM_HANDLERS,
};
