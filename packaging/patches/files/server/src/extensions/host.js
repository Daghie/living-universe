"use strict";

const path = require("path");

const { DECLARED } = require(path.join(__dirname, "points"));

function createExtensionHost(options = {}) {
  const log = options.log || require(path.join(__dirname, "../utils/logger"));
  const notifiers = new Map();
  const resolvers = new Map();

  function assertDeclared(point) {
    if (!DECLARED.has(point)) {
      throw new Error(`unknown extension point: ${point}`);
    }
  }

  return {
    onNotify(point, fn) {
      assertDeclared(point);
      if (typeof fn !== "function") {
        throw new TypeError(`listener for ${point} must be a function`);
      }
      const list = notifiers.get(point);
      if (list) list.push(fn);
      else notifiers.set(point, [fn]);
    },

    setResolver(point, fn) {
      assertDeclared(point);
      if (typeof fn !== "function") {
        throw new TypeError(`resolver for ${point} must be a function`);
      }
      if (resolvers.has(point)) {
        throw new Error(`extension point already has a resolver: ${point}`);
      }
      resolvers.set(point, fn);
    },

    // Fixed arity on purpose. Rest args would allocate an array on every call,
    // and these fire inside the 100 ms space tick.
    notify(point, a, b, c) {
      const list = notifiers.get(point);
      if (list === undefined) {
        // Only pay for validation when nothing is listening anyway, so a typo
        // still surfaces instead of silently doing nothing forever.
        assertDeclared(point);
        return undefined;
      }
      for (let i = 0; i < list.length; i += 1) {
        try {
          list[i](a, b, c);
        } catch (error) {
          log.warn(`[Extensions] ${point} listener failed: ${error.message}`);
        }
      }
      return undefined;
    },

    resolve(point, fallback, a, b, c) {
      const fn = resolvers.get(point);
      if (fn === undefined) {
        assertDeclared(point);
        return fallback;
      }
      try {
        return fn(a, b, c);
      } catch (error) {
        log.warn(`[Extensions] ${point} resolver failed: ${error.message}`);
        return fallback;
      }
    },

    // Diagnostics and tests only.
    listenerCount(point) {
      const list = notifiers.get(point);
      return list ? list.length : 0;
    },
    hasResolver(point) {
      return resolvers.has(point);
    },
    reset() {
      notifiers.clear();
      resolvers.clear();
    },
  };
}

module.exports = { createExtensionHost };
