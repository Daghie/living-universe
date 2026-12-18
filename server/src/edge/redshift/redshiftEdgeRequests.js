"use strict";

/**
 * The redshift monitor's HTTP request path, lifted out of the worker so it can be
 * tested without starting an edge process.
 *
 * The worker is a process entry point: requiring it installs lifecycle logging
 * and creates an edge host that waits on a parent IPC channel. Nothing about the
 * routing needs any of that — it needs a `req`, a `res`, and something to ask the
 * owner. So the routing lives here and the worker keeps the process.
 */

const MAX_BODY_BYTES = 64 * 1024;

/**
 * No CORS headers, deliberately.
 *
 * The only client of this listener is the HTML it serves itself from `/`, so
 * same-origin is the whole of the legitimate traffic. The
 * `Access-Control-Allow-Origin: *` that used to be set here was an instruction to
 * the browser to let ANY page in any tab read the response, and binding to
 * loopback is no defence against that — every other tab is on loopback too.
 */
function setResponseHeaders(res) {
  res.setHeader("Cache-Control", "no-store");
}

/**
 * A state-changing POST here reaches
 * `scheduleSynchronizedTimeDilationForSystems` across every loaded system, and a
 * simple POST needs no preflight to be delivered — so there is no CORS decision
 * to lean on and no `OPTIONS` the browser will ask first. The header the browser
 * does attach is `sec-fetch-site`, so that is what gets checked.
 *
 * Absent is allowed: a non-browser client (curl, a test) sends no such header,
 * and this listener is on loopback where those are the trusted callers. What is
 * refused is a browser explicitly saying the request came from somewhere else.
 * Same shape as the guard in `tools/lu-monitor/panel.js`.
 *
 * A browser without `sec-fetch-site` still sends `Origin` on a cross-origin POST, so
 * that is compared with `Host` as a fallback (stock EveJS 261115.2 added the same check).
 */
function isCrossSite(req) {
  const headers = (req && req.headers) || {};
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined) return fetchSite !== "same-origin";
  const origin = headers.origin;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== headers.host;
  } catch {
    return true;
  }
}

function sendJson(res, statusCode, body) {
  setResponseHeaders(res);
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error("body too large");
        error.code = "REDSHIFT_BODY_TOO_LARGE";
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        error.code = "REDSHIFT_BODY_INVALID";
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

const OWNER_COMMAND_BY_ROUTE = new Map([
  ["/api/autoscaler", "monitor.autoscaler"],
  ["/api/override", "monitor.override"],
]);

/**
 * @param {object} options
 * @param {() => (command: string, payload: object) => Promise<object>} options.requestOwner
 *   Read lazily on each request: the worker only learns how to reach the owner
 *   when the host starts it, which is after this router is built.
 */
function createRedshiftEdgeRouter(options = {}) {
  const resolveRequestOwner = options.requestOwner;
  if (typeof resolveRequestOwner !== "function") {
    throw new TypeError("redshift edge router requires a requestOwner resolver");
  }

  let activeRequests = 0;
  let completedRequests = 0;
  let failedRequests = 0;

  async function handleRequest(req, res) {
    activeRequests += 1;
    try {
      const route = String(req.url || "/").split("?")[0];
      const ownerCommand = OWNER_COMMAND_BY_ROUTE.get(route);
      let ownerResponse = null;
      if (req.method === "GET" && (route === "/" || route === "/api/status")) {
        ownerResponse = await resolveRequestOwner()("monitor.status", {});
      } else if (req.method === "POST" && ownerCommand) {
        if (isCrossSite(req)) {
          // Drain rather than read: the body is never parsed, so nothing a
          // cross-site caller sent reaches the owner.
          req.resume();
          sendJson(res, 403, { ok: false, error: "cross-site request refused" });
          completedRequests += 1;
          return;
        }
        ownerResponse = await resolveRequestOwner()(
          ownerCommand,
          await readJsonBody(req),
        );
      } else {
        sendJson(res, 404, { ok: false, error: "not found" });
        completedRequests += 1;
        return;
      }
      sendJson(
        res,
        Number(ownerResponse && ownerResponse.statusCode) || 200,
        ownerResponse && ownerResponse.body,
      );
      completedRequests += 1;
    } catch (error) {
      failedRequests += 1;
      const clientError = error && (
        error.code === "REDSHIFT_BODY_INVALID" ||
        error.code === "REDSHIFT_BODY_TOO_LARGE"
      );
      sendJson(res, clientError ? 400 : 502, {
        ok: false,
        error: String(error && error.message || (
          clientError ? "invalid request body" : "monitor owner unavailable"
        )),
      });
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
    }
  }

  return {
    counters() {
      return { activeRequests, completedRequests, failedRequests };
    },
    handleRequest,
  };
}

module.exports = {
  MAX_BODY_BYTES,
  createRedshiftEdgeRouter,
  isCrossSite,
};
