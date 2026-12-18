"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { Bridge } = require("./bridge");
const { buildServer } = require("./panel");

test("panel GET /api/calls forwards the explicit all switch and requires no database", async t => {
  const requests = [];
  const original = Bridge.prototype.calls;
  Bridge.prototype.calls = async options => { requests.push(options); return { online: true, available: true, calls: [] }; };
  t.after(() => { Bridge.prototype.calls = original; });
  const server = buildServer({ startMode: "debug", dbPath: path.join(os.tmpdir(), "never-created-help-calls.sqlite"),
    mapPath: null, nameBook: {}, iconBook: {} });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  for (const query of ["", "?all=1", "?all=0"]) {
    const response = await fetch(`http://127.0.0.1:${port}/api/calls${query}`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).available, true);
  }
  assert.deepEqual(requests, [{ all: false }, { all: true }, { all: false }]);
});
