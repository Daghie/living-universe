"use strict";

// Abyssal relog from character select.
//
// #04: the relog's session has session._space = null (the scene detached it).
// `session && session._space && ...` is then null, toInt(null) is 0, and the
// session's own shipid / solarsystemid2 fallback was never read, so Abyssal
// recovery refused the relog with INVALID_SESSION_CONTEXT.
//
// #10: logoff to character select keeps the session object, but the next client
// has seen none of the run's expiry/finished notices. The old receipt made the
// relog's OnAddExpiryDurationForAbyssalContent look like a duplicate, so the new
// client had no timer. The disconnect clears that one receipt (and only that).
//
// Fixes and tests contributed by Coffee (Coffee Edition, 7 Nov 2026).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const { createAbyssalSessionAudit } = require(path.join(
  repoRoot, "server/src/abyssal/runtime/abyssalSessionAudit",
));
const { createAbyssalSessionDisconnect } = require(path.join(
  repoRoot, "server/src/abyssal/runtime/abyssalSessionDisconnect",
));

const audit = createAbyssalSessionAudit({});

function relogSession(space) {
  return {
    characterID: 90000611,
    shipid: 1002003004,
    solarsystemid2: 30000142,
    _space: space,
  };
}

test("#04 a relog session with _space = null takes ship and system from the session's own fields", () => {
  const context = audit.getSessionContext(relogSession(null));
  assert.equal(context.shipID, 1002003004);
  assert.equal(context.systemID, 30000142);
  assert.equal(context.characterID, 90000611);
});

test("#04 a _space with no positive ship or system also falls back to the session fields", () => {
  const context = audit.getSessionContext(relogSession({ shipID: 0, systemID: null }));
  assert.equal(context.shipID, 1002003004);
  assert.equal(context.systemID, 30000142);
});

test("#04 a positive _space value still wins over the session fields", () => {
  const context = audit.getSessionContext(relogSession({ shipID: 555, systemID: 31000005 }));
  assert.equal(context.shipID, 555);
  assert.equal(context.systemID, 31000005);
});

test("#04 a session with neither _space nor fields still reports 0", () => {
  const context = audit.getSessionContext({ characterID: 7, _space: null });
  assert.equal(context.shipID, 0);
  assert.equal(context.systemID, 0);
});

function createDisconnect() {
  const calls = [];
  const noRun = () => null;
  const handler = createAbyssalSessionDisconnect({
    getDependencies: () => ({}),
    getCharacterID: (session) => Number(session && session.characterID) || 0,
    pausePendingAbyssalTraceActivationForCharacter: () => {},
    getIndexedPocketStateForCharacterID: noRun,
    getActivePocketStateForSession: noRun,
    getActivePocketStateForCharacterID: noRun,
    getActivePocketStateByInstanceID: noRun,
    getActiveTraceStateForCharacterID: noRun,
    clearAbyssalSessionState: (session) => calls.push(["clearAbyssalSessionState", session]),
  });
  return { handler, calls };
}

test("#10 a disconnect drops the expiry receipt so the relog's timer notice is not a duplicate", () => {
  const { handler } = createDisconnect();
  const session = {
    characterID: 90000611,
    abyssalDungeonTrackingNotificationState: {
      runID: 4001,
      expiryReceiptKey: "4001:1800000000000",
      finishedReceiptKey: "4001:7:1",
    },
    otherField: "kept",
  };

  const result = handler.handleAbyssalSessionDisconnect(session);

  assert.equal(result.success, true);
  assert.equal(
    session.abyssalDungeonTrackingNotificationState,
    undefined,
    "the old receipt would drop the relog's OnAddExpiryDurationForAbyssalContent as ALREADY_SENT",
  );
  assert.equal(session.otherField, "kept");
});

test("#10 the receipt is cleared by the disconnect itself, not by clearAbyssalSessionState", () => {
  const { handler, calls } = createDisconnect();
  const session = {
    characterID: 90000611,
    abyssalDungeonTrackingNotificationState: { runID: 4001, expiryReceiptKey: "4001:1" },
  };
  handler.handleAbyssalSessionDisconnect(session);
  assert.deepEqual(calls, [], "exit flows call clearAbyssalSessionState and resend OnAbyssalContentFinished after it, relying on the receipt");
});

test("#10 a disconnect with no session or no receipt does not throw", () => {
  const { handler } = createDisconnect();
  assert.doesNotThrow(() => handler.handleAbyssalSessionDisconnect(null));
  const session = { characterID: 90000611 };
  assert.doesNotThrow(() => handler.handleAbyssalSessionDisconnect(session));
  assert.equal("abyssalDungeonTrackingNotificationState" in session, false);
});
