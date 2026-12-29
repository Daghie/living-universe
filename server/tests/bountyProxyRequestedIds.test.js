"use strict";

// bountyProxy.GetBounties must answer with one row per requested owner id.
//
// The client indexes the reply by id and does not check first:
//
//   bountySvc.GetBounty(*ownerIDs):
//     self.FetchBounties(ownerIDs)
//     return sum(self.bounties[ownerID][0].bounty for ownerID in ownerIDs)
//
// so a missing row is an unhandled KeyError inside the selected-item panel's
// update, which dies before it draws the icon or the action buttons and before
// it arms its own refresh timer -- the panel then shows a name and a distance
// and never updates again. Living Universe bot pilots are the ones that expose
// it: their character ids are synthetic and are not rows in `characters`.
//
// The request arrives in whatever shape the client's marshal produced. It sends
// a Python *set* (`{targetID for targetID in targetIDs if self.IsObsolete(...)}`),
// which reaches the decoder as a PyObjectEx, not as a list.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const BountyProxyService = require(path.join(
  repoRoot,
  "server/src/services/bounty/bountyProxyService",
));

// Nokane Saanara, the Independent Shuttle Pilot whose selection froze the
// panel in Jita, plus the corporation and alliance ids the same slim item
// carries. An NPC ship reports allianceID 0, and 0 is not None, so the client
// asks about it too.
const NPC_PILOT_ID = 2120000025;
const NPC_CORP_ID = 1000014;
const NO_ALLIANCE = 0;

const SESSION = { charid: 140000005, corpid: 1000044, allianceid: 0 };

function service() {
  return new BountyProxyService();
}

// The handler calls `log.warn` through the shared logger's exports object, so
// swapping the property intercepts it.
const log = require(path.join(repoRoot, "server/src/utils/logger"));

function captureWarnings(run) {
  const warnings = [];
  const originalWarn = log.warn;
  log.warn = (message) => warnings.push(String(message));
  try {
    run();
  } finally {
    log.warn = originalWarn;
  }
  return warnings;
}

// The decoder's shapes, as they reach a Handle_: a marshalled list, a
// marshalled set, and the PyObjectEx a Python set actually arrives as.
function asList(ids) {
  return { type: "list", items: ids };
}

function asSet(ids) {
  return { type: "set", items: ids };
}

// A PyObjectEx whose payload is in the list section -- the list-like extension
// shape (CRowset and friends).
function asObjectExList(ids) {
  return {
    type: "objectex1",
    header: { type: "object", name: "__builtin__.set", args: null },
    list: ids,
    dict: [],
  };
}

// What a Python set actually looks like coming off the decoder. `set` reduces
// to `(set, (items,))`, so the ids ride in the HEADER's args; the list and dict
// sections stay empty. This is the shape FetchBounties sends.
function asPythonSet(ids) {
  return {
    type: "objectex1",
    header: {
      type: "object",
      name: "__builtin__.set",
      args: { type: "tuple", items: [{ type: "list", items: ids }] },
    },
    list: [],
    dict: [],
  };
}

// The same reduced Python set as `asPythonSet`, in the shape the live decoder
// actually hands the handler: the header is the bare `(callable, args)` tuple
// rather than an object, so the callable arrives as a token naming the reduced
// type. Taken verbatim from a 3396210 client's FetchBounties poll -- the object
// form above is what the fixtures assumed, and the difference is why an empty
// poll warned on a running server while every case here passed.
function asPythonSetTokenHeader(ids) {
  return {
    type: "objectex1",
    header: [
      { type: "token", value: "__builtin__.set" },
      [{ type: "list", items: ids }],
    ],
    list: [],
    dict: [],
  };
}

function rowsByTargetID(reply) {
  const items = reply && Array.isArray(reply.items) ? reply.items : reply;
  assert.ok(Array.isArray(items), "GetBounties must answer with a list");
  const byID = new Map();
  for (const entry of items) {
    assert.ok(Array.isArray(entry) && entry.length === 2,
      "each row is a (targetID, payload) pair");
    // buildKeyVal: object("util.KeyVal", args=dict(entries)).
    const payload = entry[1];
    const args = payload && payload.args;
    const fields = new Map(args && Array.isArray(args.entries) ? args.entries : []);
    byID.set(entry[0], fields);
  }
  return byID;
}

function assertAnswersEveryID(shapeName, reply, ids) {
  const rows = rowsByTargetID(reply);
  for (const id of ids) {
    const row = rows.get(id);
    assert.ok(row, `${shapeName}: no row for requested id ${id}`);
    // The client caches by the payload's own targetID, not by the pair key, so
    // an echoed id that does not match is the same failure as a missing row.
    assert.equal(row.get("targetID"), id,
      `${shapeName}: row for ${id} echoed targetID ${row.get("targetID")}`);
  }
}

const REQUESTED = [NPC_PILOT_ID, NPC_CORP_ID, NO_ALLIANCE];

test("GetBounties answers every requested id when the ids arrive as a list", () => {
  const reply = service().Handle_GetBounties([asList(REQUESTED)], SESSION);
  assertAnswersEveryID("list", reply, REQUESTED);
});

test("GetBounties answers every requested id when the ids arrive as a set", () => {
  const reply = service().Handle_GetBounties([asSet(REQUESTED)], SESSION);
  assertAnswersEveryID("set", reply, REQUESTED);
});

test("GetBounties answers every requested id when the ids arrive in an objectex list", () => {
  const reply = service().Handle_GetBounties([asObjectExList(REQUESTED)], SESSION);
  assertAnswersEveryID("objectex list", reply, REQUESTED);
});

// The one the selected-item panel actually hits.
test("GetBounties answers every requested id when the ids arrive as a Python set", () => {
  const reply = service().Handle_GetBounties([asPythonSet(REQUESTED)], SESSION);
  assertAnswersEveryID("python set", reply, REQUESTED);
});

// The shape the running server sees. Extraction already reads it -- the token
// naming the callable yields no integer and is skipped -- which is why this was
// only ever a wrong warning and never a wrong answer.
test("GetBounties answers every requested id when the Python set has a token header", () => {
  const reply = service().Handle_GetBounties([asPythonSetTokenHeader(REQUESTED)], SESSION);
  assertAnswersEveryID("python set with a token header", reply, REQUESTED);
});

test("GetBounties answers a bare array of ids", () => {
  const reply = service().Handle_GetBounties([REQUESTED], SESSION);
  assertAnswersEveryID("array", reply, REQUESTED);
});

// FetchBounties polls with a set comprehension that is empty whenever nothing
// in the panel is stale, so an empty Python set is the single most common
// argument this handler sees. It means "the whole board", not "an argument we
// failed to decode", and must not warn.
test("an empty request is not warned about, in any shape the decoder produces", () => {
  const emptyShapes = [
    ["nothing", undefined],
    ["bare array", []],
    ["marshalled list", asList([])],
    ["marshalled set", asSet([])],
    ["objectex list", asObjectExList([])],
    ["python set", asPythonSet([])],
    ["python set with no args", { type: "objectex1", header: { type: "object", name: "__builtin__.set", args: null }, list: [], dict: [] }],
    ["python set with a token header", asPythonSetTokenHeader([])],
  ];

  for (const [shapeName, shape] of emptyShapes) {
    const warnings = captureWarnings(() => {
      const args = shape === undefined ? [] : [shape];
      service().Handle_GetBounties(args, SESSION);
    });
    assert.deepEqual(warnings, [], `${shapeName}: empty request warned`);
  }
});

// The warning still has to fire for an argument that carried something we could
// not decode -- answering that with the board is a silently wrong answer.
test("an undecodable request still warns", () => {
  const warnings = captureWarnings(() => {
    service().Handle_GetBounties([{ type: "cpicked", data: "not-a-set" }], SESSION);
  });
  assert.equal(warnings.length, 1, "undecodable request must warn once");
});

test("an undecodable request that holds a BigInt is answered and warned about, not refused", () => {
  let reply = null;
  const warnings = captureWarnings(() => {
    reply = service().Handle_GetBounties([{ type: "cpicked", data: 5n }], SESSION);
  });
  assert.ok(reply, "the client gets its answer");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /"data":"5n"/);
});
