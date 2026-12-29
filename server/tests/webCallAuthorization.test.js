"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { authorizeWebCall, assertAuthorizedWebCall } = require(path.join(__dirname,
  "../src/_secondary/express/webCallAuthorization"));
const { WEB_CALL_POLICIES } = require(path.join(__dirname,
  "../src/_secondary/express/webCallPolicies"));
const { buildServiceHandlerIndex, assertIndexIsPlausible } = require(path.join(__dirname,
  "helpers/serviceHandlerIndex"));

const session = { userid: 10, characterID: 20, corporationID: 30, shipid: 40, fleetid: 50 };
const live = { path: "call", session, persistent: true };
function call(service, method, args = [], extra = {}) {
  return { service, method, args, kwargs: null, ...extra };
}

test("every audited pair has a frozen, explicit policy", () => {
  // 717 since EveJS 0.12.8 took the two LSC pairs out of the web bridge contract
  // with the browser chat gateway, 718 since EveJS 261018.1 added
  // invbroker.ImportExportWithPlanet, 730 since EveJS 261126.2 added 12 pairs,
  // 731 since EveJS 261130.2 added skillHandler.RespecCharacter
  // (calendar edits, store/fast-checkout reads, PLEX vault, FW/insurgency reads),
  // 733 since EveJS 261223.2 added config.GetOldStationData and
  // RWManager.solarsystem_contains_rw_instances (two reads, checked below);
  // the contract file carries the same count.
  assert.equal(WEB_CALL_POLICIES.length, 733);
  assert.equal(new Set(WEB_CALL_POLICIES.map(p => `${p.service} ${p.method}`)).size, 733);
  for (const pair of ["config.GetOldStationData", "RWManager.solarsystem_contains_rw_instances"]) {
    const policy = WEB_CALL_POLICIES.find(p => `${p.service}.${p.method}` === pair);
    assert.ok(policy, `${pair} has a policy`);
    assert.deepEqual([policy.kind, policy.scope, [...policy.paths]], ["read", "character", ["call"]], pair);
  }
  for (const policy of WEB_CALL_POLICIES) {
    assert.ok(Object.isFrozen(policy));
    assert.ok(Object.isFrozen(policy.paths));
    assert.ok(["read", "mutation", "bind", "selection"].includes(policy.kind));
    assert.ok(["account", "character"].includes(policy.scope));
    assert.equal(policy.confirmation, policy.kind === "mutation");
    assert.ok(policy.paths.length > 0);
    assert.ok(policy.paths.every(p => ["call", "bind", "bound", "select"].includes(p)));
  }
});

// Everything above holds the table against itself: 733 entries, unique keys,
// legal kinds. None of it ever opens a service class, so a listed pair whose
// handler was renamed or deleted was a green suite and a runtime 404 -- and the
// table is the security surface for every call the browser makes.
//
// This resolves each pair against the tree. See tests/helpers/serviceHandlerIndex.js
// for why it reads source rather than requiring 205 services.
test("every listed pair resolves to a real Handle_ method", (t) => {
  const index = buildServiceHandlerIndex();
  const scanned = assertIndexIsPlausible(assert, index);

  const unresolved = [];
  for (const policy of WEB_CALL_POLICIES) {
    const handlers = index.handlersByService.get(policy.service);
    if (!handlers) unresolved.push(`${policy.service}.${policy.method} (no such service)`);
    else if (!handlers.has(policy.method)) unresolved.push(`${policy.service}.${policy.method}`);
  }
  // All of them, not the first: a rename usually moves a handful of siblings at
  // once, and being told one at a time costs a run each.
  assert.deepEqual(unresolved, [], `${unresolved.length} listed pair(s) name no handler`);

  // The other direction is a gap, not a fault. A listed service almost always has
  // methods the browser is deliberately not given -- charUnboundMgr.DeleteCharacter
  // is the entry in the file header -- so this is a number to watch rather than a
  // rule to keep. It only counts services the table already names; the ~140 it
  // does not name are not "missing" in any sense.
  const listedServices = new Set(WEB_CALL_POLICIES.map(policy => policy.service));
  const listedPairs = new Set(WEB_CALL_POLICIES.map(policy => `${policy.service}.${policy.method}`));
  let unlisted = 0;
  for (const service of listedServices) {
    for (const method of index.handlersByService.get(service) || []) {
      if (!listedPairs.has(`${service}.${method}`)) unlisted += 1;
    }
  }
  t.diagnostic(
    `${WEB_CALL_POLICIES.length} listed pairs resolved against ${scanned.handlers} Handle_ `
    + `methods on ${scanned.services} services; ${unlisted} unlisted method(s) on the `
    + `${listedServices.size} services the table names`,
  );
});

// server/contracts/evejs-web-bridge-contract.json carries the same 731 pairs and
// was maintained by hand: its sha256 was computed by nothing and checked by
// nothing, and `sources` still pointed at a WEB_CALL_ALLOWLIST that moved out of
// the gateway. The file stays -- it also carries the BFF write policy and the
// boundary, which live nowhere else -- but its allowlist is now a mirror this
// proves, rather than a second copy nobody reconciles.
test("the web-bridge contract mirrors the policy table", () => {
  const contract = require(path.join(__dirname, "../contracts/evejs-web-bridge-contract.json"));
  const pairs = WEB_CALL_POLICIES.map(policy => `${policy.service}.${policy.method}`).sort();
  assert.equal(contract.gatewayAllowlist.count, WEB_CALL_POLICIES.length);
  assert.deepEqual(contract.gatewayAllowlist.pairs, pairs);
  assert.equal(
    contract.gatewayAllowlist.sha256,
    crypto.createHash("sha256").update(JSON.stringify(pairs)).digest("hex"),
  );
});

test("unknown pairs, malformed calls and fake character sessions fail closed", () => {
  assert.equal(authorizeWebCall(call("charUnboundMgr", "DeleteCharacter"), live).code, "CALL_NOT_ALLOWED");
  for (const malformed of [null, {}, call("account", "GetCashBalance", {}),
    call("account", "GetCashBalance", [], { kwargs: [] }),
    call("account", "GetCashBalance", [], { confirm: "true" })]) {
    assert.equal(authorizeWebCall(malformed, live).code, "CALL_INVALID");
  }
  assert.equal(authorizeWebCall(call("account", "GetCashBalance"), live).allowed, true);
  assert.equal(authorizeWebCall(call("account", "GetCashBalance"), { ...live, persistent: false }).allowed, false);
  assert.equal(authorizeWebCall(call("account", "GetCashBalance"), { ...live, session: { userid: 10 } }).allowed, false);
});

test("account selection is restricted to its own path", () => {
  const account = { session: { userid: 10 }, path: "call" };
  assert.equal(authorizeWebCall(call("charUnboundMgr", "GetCharacterSelectionData"), account).allowed, true);
  assert.equal(authorizeWebCall(call("charUnboundMgr", "SelectCharacterID", [20]), account).allowed, false);
  assert.equal(authorizeWebCall(call("charUnboundMgr", "SelectCharacterID", [20]), { ...account, path: "select" }).allowed, true);
  assert.equal(authorizeWebCall(call("account", "GetCashBalance"), { ...live, path: "select" }).allowed, false);
});

test("every mutation requires an explicit boolean confirmation", () => {
  for (const policy of WEB_CALL_POLICIES.filter(p => p.kind === "mutation" && !p.blocked)) {
    const context = { ...live, path: policy.paths[0], bound: { serviceName: policy.service, fleetID: 50 } };
    const request = call(policy.service, policy.method);
    assert.equal(authorizeWebCall(request, context).code, "CALL_CONFIRMATION_REQUIRED", `${policy.service}.${policy.method}`);
    assert.equal(authorizeWebCall({ ...request, confirm: false }, context).code, "CALL_CONFIRMATION_REQUIRED");
    assert.equal(authorizeWebCall({ ...request, confirm: true }, context).allowed, true, `${policy.service}.${policy.method}`);
  }
  assert.throws(() => assertAuthorizedWebCall(call("account", "GiveCash"), live),
    { code: "CALL_CONFIRMATION_REQUIRED", statusCode: 403 });
});

test("all blocked audit findings stay refused even with confirmation", () => {
  for (const policy of WEB_CALL_POLICIES.filter(p => p.blocked)) {
    for (const dispatchPath of ["call", "bind", "bound", "select"]) {
      assert.equal(authorizeWebCall(call(policy.service, policy.method, [], { confirm: true }),
        { ...live, path: dispatchPath, bound: { serviceName: policy.service, fleetID: 50 } }).code, "CALL_NOT_ALLOWED");
    }
  }
});

test("audited identity arguments can only select the session's own identity", () => {
  for (const policy of WEB_CALL_POLICIES.filter(p => p.argumentScope)) {
    const { index, field } = policy.argumentScope;
    const args = Array(index + 1).fill(null);
    args[index] = session[field];
    const request = call(policy.service, policy.method, args, { confirm: true });
    assert.equal(authorizeWebCall(request, live).allowed, true);
    assert.equal(authorizeWebCall({ ...request, kwargs: { [field]: 999 } }, live).allowed, false);
    args[index] = 999;
    assert.equal(authorizeWebCall(request, live).allowed, false, `${policy.service}.${policy.method}`);
  }
});

test("fleet binds reject foreign fleets, and handles expire when fleet membership changes", () => {
  const context = { ...live, path: "bind" };
  assert.equal(authorizeWebCall(call("fleetObjectHandler", "MachoBindObject"), context).allowed, true);
  assert.equal(authorizeWebCall(call("fleetObjectHandler", "MachoBindObject", [[50]]), context).allowed, true);
  for (const args of [[[999]], [999], [[50, 999]]]) {
    assert.equal(authorizeWebCall(call("fleetObjectHandler", "MachoBindObject", args), context).allowed, false);
  }
  const request = call("fleetObjectHandler", "GetMotd");
  const bound = { serviceName: "fleetObjectHandler", fleetID: 50 };
  assert.equal(authorizeWebCall(request, { ...live, path: "bound", bound }).allowed, true);
  assert.equal(authorizeWebCall(request, { ...live, path: "bound", bound, session: { ...session, fleetid: 51 } }).allowed, false);
  assert.equal(authorizeWebCall(request, live).allowed, false);
  assert.equal(authorizeWebCall(request, { ...live, path: "bound" }).allowed, false);
});

test("nested bind calls cannot bypass policy, confirmation, scope or shape checks", () => {
  const context = { ...live, path: "bind" };
  const bind = nested => call("invbroker", "MachoBindObject", [null, nested]);
  assert.equal(authorizeWebCall(bind(["GetInventory", []]), context).allowed, true);
  assert.equal(authorizeWebCall(bind(["GetCapacity", []]), context).allowed, true);
  assert.equal(authorizeWebCall(bind(["TrashItems", []]), context).code, "CALL_CONFIRMATION_REQUIRED");
  assert.equal(authorizeWebCall({ ...bind(["TrashItems", []]), confirm: true }, context).allowed, true);
  for (const nested of [["DestroyItem", []], ["MachoBindObject", []], ["GetItem", [999]]]) {
    assert.equal(authorizeWebCall({ ...bind(nested), confirm: true }, context).code, "CALL_NOT_ALLOWED");
  }
  for (const nested of [[], "GetCapacity", [{ value: "GetCapacity" }, []],
    ["GetCapacity", false], ["GetCapacity", {}], ["GetCapacity", [], []], ["GetCapacity", [], null, 4]]) {
    assert.equal(authorizeWebCall(bind(nested), context).code, "CALL_INVALID");
  }
  assert.equal(authorizeWebCall(call("planetMgr", "MachoBindObject", [1,
    ["GetFullNetworkForOwner", [1, 999]]]), context).allowed, false);
  assert.equal(authorizeWebCall(bind(["GetCapacity", []]), live).allowed, false);
});
