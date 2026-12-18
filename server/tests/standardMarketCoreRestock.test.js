"use strict";

// LU Standard Market v2 (owner decision 17 Nov 2026): the 48 h NPC restock (b22 R2) also refills the
// Upwell Quantum Cores added as seed lines. No code was needed - R2 refills any seed line below its starting
// quantity - so this pins that the core lines qualify and how their price moves: the anchor is the SDE base
// price (no LU catalog good). With no player or faction offer, each refill walks at most 10 % inside
// 0.8-1.25 x that anchor. With one, the line sits just above the best offer x (1 + markup), up to 2 x the
// anchor; above that the refill is skipped.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const rules = require(path.join(__dirname, "../src/_secondary/factionMarkets/npcRestock"));

const ASTRAHUS_CORE = { typeID: 56201, basePrice: 600_000_000 };

test("a sold-down core seed line is restockable; a full one or a faction stock key is not", () => {
  const row = { station_id: 60003760, type_id: ASTRAHUS_CORE.typeID, quantity: 3, initial_quantity: 10 };
  assert.equal(rules.isRestockable(row, () => false), true);
  assert.equal(rules.isRestockable({ ...row, quantity: 10 }, () => false), false);
  assert.equal(rules.isRestockable(row, () => true), false, "faction production stock is never an NPC line");
});

test("a core's refill price stays inside 0.8-1.25 x its SDE base price and above the best offers", () => {
  const anchor = ASTRAHUS_CORE.basePrice;
  const cfg = rules.readConfig({});
  for (const seed of ["a", "b", "c", "d", "e"]) {
    const decision = rules.priceLine({ anchor, previous: anchor * 1.25, bestAsk: null, bestBid: null, phantomCeil: null,
      markup: cfg.markup, walk: cfg.walk, seed: `${seed}:60003760:56201` });
    assert.notEqual(decision.action, "skip", JSON.stringify(decision));
    assert.ok(decision.price >= 0.8 * anchor && decision.price <= 1.25 * anchor, `price ${decision.price}`);
  }
  const undercut = rules.priceLine({ anchor, previous: anchor, bestAsk: anchor * 1.2, bestBid: null, phantomCeil: null,
    markup: cfg.markup, walk: cfg.walk, seed: "f:60003760:56201" });
  assert.ok(undercut.price >= anchor * 1.2 * (1 + cfg.markup) - 0.01, `stays above a player ask: ${undercut.price}`);
});
