"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("path");

const {
  createRedshiftEdgeRouter,
  isCrossSite,
} = require(path.join(__dirname, "../src/edge/redshift/redshiftEdgeRequests"));

// WHY THIS RUNS IN THE FAST LANE.
//
// redshiftEdgeRequests.js requires nothing at all -- no node:http, no gameStore,
// no edge host. It is handed a `req`, a `res` and a function to reach the owner,
// and every one of those is a fake below. No socket is opened and no port is
// bound.
//
// The module exists because the request path used to live inside
// redshiftEdgeProcess.worker.js, which cannot be required without starting an
// edge process, so none of this was testable. These are the first tests on it.
//
// What they are really guarding is that a POST reaching
// `scheduleSynchronizedTimeDilationForSystems` -- which slows every loaded
// system in the cluster -- cannot be sent by a page the player merely happens to
// have open in another tab.

function fakeRequest({ body = null, headers = {}, method = "GET", url = "/" } = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.method = method;
  req.url = url;
  req.destroyed = false;
  req.resumed = false;
  req.destroy = () => {
    req.destroyed = true;
  };
  // The router either reads the body or drains it. `resume` records the drain;
  // the deferred emit lets a handler subscribe before anything arrives.
  req.resume = () => {
    req.resumed = true;
  };
  if (body !== null) {
    setImmediate(() => {
      req.emit("data", Buffer.from(body));
      req.emit("end");
    });
  } else {
    setImmediate(() => req.emit("end"));
  }
  return req;
}

function fakeResponse() {
  return {
    body: null,
    ended: false,
    end(chunk) {
      this.body = chunk;
      this.ended = true;
    },
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    statusCode: null,
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      Object.assign(this.headers, headers || {});
    },
  };
}

function routerWithOwner(owner) {
  const calls = [];
  const router = createRedshiftEdgeRouter({
    requestOwner: () => (command, payload) => {
      calls.push({ command, payload });
      return owner(command, payload);
    },
  });
  return { calls, router };
}

const OK_OWNER = async () => ({ body: { ok: true }, statusCode: 200 });

test("sec-fetch-site is judged as absent-allowed, cross-site-refused", () => {
  // Absent is the non-browser caller: curl, or a test. This listener is on
  // loopback, where those are the trusted ones.
  assert.equal(isCrossSite({ headers: {} }), false);
  assert.equal(isCrossSite({ headers: { "sec-fetch-site": "same-origin" } }), false);
  // Everything a browser says when the request did NOT come from the monitor's
  // own page.
  for (const site of ["cross-site", "same-site", "none"]) {
    assert.equal(
      isCrossSite({ headers: { "sec-fetch-site": site } }),
      true,
      `${site} should be refused`,
    );
  }
});

test("a cross-site POST to /api/override is refused without reaching the owner", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);
  const req = fakeRequest({
    body: JSON.stringify({ factor: 0.1 }),
    headers: { "sec-fetch-site": "cross-site" },
    method: "POST",
    url: "/api/override",
  });
  const res = fakeResponse();

  await router.handleRequest(req, res);

  assert.equal(res.statusCode, 403);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    error: "cross-site request refused",
  });
  // The point of the whole item: the owner is never asked, so no time dilation
  // is scheduled.
  assert.deepEqual(calls, []);
  assert.equal(req.resumed, true, "the refused body should be drained");
});

test("a cross-site POST to /api/autoscaler is refused the same way", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);
  const res = fakeResponse();

  await router.handleRequest(
    fakeRequest({
      body: JSON.stringify({ enabled: false }),
      headers: { "sec-fetch-site": "cross-site" },
      method: "POST",
      url: "/api/autoscaler",
    }),
    res,
  );

  assert.equal(res.statusCode, 403);
  assert.deepEqual(calls, []);
});

test("a same-origin POST still reaches the owner with its body", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);
  const res = fakeResponse();

  await router.handleRequest(
    fakeRequest({
      body: JSON.stringify({ factor: 0.5, systemID: 30_000_142 }),
      headers: { "sec-fetch-site": "same-origin" },
      method: "POST",
      url: "/api/override",
    }),
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [{
    command: "monitor.override",
    payload: { factor: 0.5, systemID: 30_000_142 },
  }]);
});

test("a POST with no sec-fetch-site header reaches the owner, so curl still works", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);
  const res = fakeResponse();

  await router.handleRequest(
    fakeRequest({
      body: JSON.stringify({ enabled: true }),
      method: "POST",
      url: "/api/autoscaler",
    }),
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls, [{ command: "monitor.autoscaler", payload: { enabled: true } }]);
});

test("no response carries a CORS header", async () => {
  const { router } = routerWithOwner(OK_OWNER);
  const cases = [
    { method: "GET", url: "/" },
    { method: "GET", url: "/api/status" },
    { method: "OPTIONS", url: "/api/override" },
    { method: "GET", url: "/nope" },
    {
      body: "{}",
      headers: { "sec-fetch-site": "same-origin" },
      method: "POST",
      url: "/api/override",
    },
    {
      body: "{}",
      headers: { "sec-fetch-site": "cross-site" },
      method: "POST",
      url: "/api/override",
    },
  ];

  for (const options of cases) {
    const res = fakeResponse();
    await router.handleRequest(fakeRequest(options), res);
    for (const header of [
      "access-control-allow-origin",
      "access-control-allow-methods",
      "access-control-allow-headers",
    ]) {
      assert.equal(
        res.headers[header],
        undefined,
        `${options.method} ${options.url} should not set ${header}`,
      );
    }
    assert.equal(res.headers["cache-control"], "no-store");
  }
});

test("OPTIONS is a 404 now, because without CORS there is no preflight to answer", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);
  const res = fakeResponse();

  await router.handleRequest(
    fakeRequest({ method: "OPTIONS", url: "/api/override" }),
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.deepEqual(calls, []);
});

test("a GET on / and /api/status asks the owner for status", async () => {
  const { calls, router } = routerWithOwner(async () => ({
    body: { ok: true, tidi: 1 },
    statusCode: 200,
  }));

  for (const url of ["/", "/api/status", "/api/status?verbose=1"]) {
    const res = fakeResponse();
    await router.handleRequest(fakeRequest({ url }), res);
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(JSON.parse(res.body), { ok: true, tidi: 1 });
  }
  assert.deepEqual(calls.map((call) => call.command), [
    "monitor.status",
    "monitor.status",
    "monitor.status",
  ]);
});

test("a GET cannot reach the state-changing routes", async () => {
  const { calls, router } = routerWithOwner(OK_OWNER);

  for (const url of ["/api/override", "/api/autoscaler"]) {
    const res = fakeResponse();
    await router.handleRequest(fakeRequest({ url }), res);
    assert.equal(res.statusCode, 404, url);
  }
  assert.deepEqual(calls, []);
});

test("an unparseable body is a 400 and an unreachable owner is a 502", async () => {
  const { router } = routerWithOwner(OK_OWNER);
  const badBody = fakeResponse();
  await router.handleRequest(
    fakeRequest({
      body: "not json",
      headers: { "sec-fetch-site": "same-origin" },
      method: "POST",
      url: "/api/override",
    }),
    badBody,
  );
  assert.equal(badBody.statusCode, 400);

  const { router: failing } = routerWithOwner(async () => {
    throw new Error("owner is down");
  });
  const ownerDown = fakeResponse();
  await failing.handleRequest(fakeRequest({ url: "/api/status" }), ownerDown);
  assert.equal(ownerDown.statusCode, 502);
  assert.equal(JSON.parse(ownerDown.body).error, "owner is down");
});

test("the counters the status command reports track completions and failures", async () => {
  const { router } = routerWithOwner(OK_OWNER);
  assert.deepEqual(router.counters(), {
    activeRequests: 0,
    completedRequests: 0,
    failedRequests: 0,
  });

  await router.handleRequest(fakeRequest({ url: "/api/status" }), fakeResponse());
  // A refusal is a completed request: the listener answered it.
  await router.handleRequest(
    fakeRequest({
      headers: { "sec-fetch-site": "cross-site" },
      method: "POST",
      url: "/api/override",
    }),
    fakeResponse(),
  );
  await router.handleRequest(fakeRequest({ url: "/nope" }), fakeResponse());

  assert.deepEqual(router.counters(), {
    activeRequests: 0,
    completedRequests: 3,
    failedRequests: 0,
  });

  const { router: failing } = routerWithOwner(async () => {
    throw new Error("owner is down");
  });
  await failing.handleRequest(fakeRequest({ url: "/api/status" }), fakeResponse());
  assert.deepEqual(failing.counters(), {
    activeRequests: 0,
    completedRequests: 0,
    failedRequests: 1,
  });
});
