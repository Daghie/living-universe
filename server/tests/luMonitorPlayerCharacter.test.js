"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const bridge = require("../src/_secondary/luMonitor/server").__testing;

function seams(sessions, walletState) {
  return {
    sessionRegistry: { getSessions: () => sessions },
    structureLocation: { isDockedSession: () => false, getDockedLocationID: () => 0 },
    worldData: { getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.95 }) },
    itemStore: null,
    walletState,
  };
}

test("the player Monitor's character is the first one logged in, with the wallet and nothing else", () => {
  const wallet = { getCharacterWallet: (id) => (id === 42 ? { balance: 1_000_000_000.5 } : null) };
  const answer = bridge.collectPlayerCharacter(seams([{ characterID: 42, characterName: "Owner Pilot", _space: { systemID: 30000142 } },
    { characterID: 43, characterName: "Second" }], wallet), 1234);
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.character, { characterID: 42, characterName: "Owner Pilot", balance: 1_000_000_000.5 });
  assert.deepEqual(Object.keys(answer.character), ["characterID", "characterName", "balance"], "no system, ship or station");
});

test("nobody logged in is a null character; a missing or failing wallet is a null balance, not an error", () => {
  assert.equal(bridge.collectPlayerCharacter(seams([], null)).character, null);
  const one = [{ characterID: 7, characterName: "Pilot" }];
  assert.equal(bridge.collectPlayerCharacter(seams(one, null)).character.balance, null);
  assert.equal(bridge.collectPlayerCharacter(seams(one, { getCharacterWallet() { throw new Error("no wallet"); } })).character.balance, null);
  assert.equal(bridge.collectPlayerCharacter(seams(one, { getCharacterWallet: () => ({ balance: "x" }) })).character.balance, null);
});

test("My Orders: the first character's open orders, split by side, with no order or station IDs", async () => {
  const asked = [];
  const marketDaemon = { call: async (method, params) => { asked.push([method, params]); return [
    { state: "open", row: { type_id: 34, bid: false, price: 5, vol_remaining: 10, vol_entered: 20, station_id: 60000004, issued_at: "2026-12-01T00:00:00Z", duration_days: 90 } },
    { state: "cancelled", row: { type_id: 35, bid: true, price: 1, vol_remaining: 1, vol_entered: 1 } }]; } };
  const one = [{ characterID: 7, characterName: "Pilot" }];
  const answer = await bridge.collectPlayerOrders({ ...seams(one, null), marketDaemon }, 1234);
  assert.deepEqual(asked, [["GetCharOrders", { owner_id: 7, is_corp: false }]]);
  assert.equal(answer.orders.length, 1);
  assert.deepEqual(Object.keys(answer.orders[0]), ["typeID", "typeName", "buy", "price", "remaining", "entered", "stationName", "expiresAtMs"]);
  assert.equal((await bridge.collectPlayerOrders(seams([], null))).character, null);
  assert.equal((await bridge.collectPlayerOrders(seams(one, null))).available, false);
});

test("with two characters logged in the header lists both and follows the one asked for (an unknown id falls back to the first)", async () => {
  const wallet = { getCharacterWallet: (id) => ({ balance: id * 10 }) };
  const two = [{ characterID: 42, characterName: "Owner Pilot" }, { characterID: 43, characterName: "Second" }];
  const picked = bridge.collectPlayerCharacter(seams(two, wallet), 1, 43);
  assert.deepEqual(picked.character, { characterID: 43, characterName: "Second", balance: 430 });
  assert.deepEqual(picked.characters, [{ characterID: 42, characterName: "Owner Pilot" }, { characterID: 43, characterName: "Second" }]);
  assert.equal(bridge.collectPlayerCharacter(seams(two, wallet), 1, 999).character.characterID, 42);
  const asked = [];
  const marketDaemon = { call: async (method, params) => { asked.push(params.owner_id); return []; } };
  const orders = await bridge.collectPlayerOrders({ ...seams(two, null), marketDaemon }, 1, 43);
  assert.deepEqual(asked, [43]);
  assert.equal(orders.character, "Second");
});
