# Phantom bid universe builder

Static, offline. Builds what the phantom NPC buy orders (b21) may bid on and the price limits for each item.

```
node tools/phantom-bids/build-phantom-bid-universe.js            # write the universe and the coverage report
node tools/phantom-bids/build-phantom-bid-universe.js --check    # exit 1 if the committed files differ
node tools/phantom-bids/extract-tq-reference.js --snapshot <market-orders-*.v3.csv.bz2>   # refresh data/tqReference.json
```

| File | What |
|---|---|
| `server/src/_secondary/phantomBids/phantomBidUniverse.json` | `{ version, generatedAt, ranges: [{ rangeID, name, kind, items: [{ typeID, base, ceiling, class, volume }] }] }`. `base` is the reference bid (high-sec, before the random spread), `ceiling` the absolute maximum bid after spread, jitter and security factor. `class` is `common` or `special` (special = faction, deadspace, officer, overseer effects, ghost parts: quantity <= 2, rare lane). `volume` is m3 per unit, for the row volume cap |
| `tools/phantom-bids/phantomBidCoverage.json` | Every candidate: listed (price source, caps applied, which loot source reaches it) or skipped with a reason, plus counts and the 61 loot tables |
| `phantomBidConfig.json` | Bid fractions, ceiling factors, exclusions, and the runtime cap/cycle defaults (`runtime`) |
| `data/tqReference.json` | Jita sell/buy of a real TQ order book (3 Oct 2026). Only ever used to cap a price that looks too high |

Candidates: every typeID reachable from the rat loot rule tables, hackable-container tables, mining/exploration outputs
(ore, ice, gas, minerals, moon materials, salvage) and mission item rewards. Left out, with a reason: unpublished, not on
the market (this removes mission objective items and unsellable goods), blueprints, ships, skills, compressed ore,
anything with no price. No price is invented: manifest, else blueprint materials, else static basePrice, else the item
is left out. Research and the reasons for each number: `internal-docs/RESEARCH-phantom-prices-loot-20261107.md`.

Ceiling = min(0.65 x LU anchor, 0.7 x lowest NPC ask (0.8 x anchor, starter-shop price), 0.65 x reference, 0.9 x best
reprocess return). The 0.65 x anchor term is implied by the 0.7 x 0.8 x anchor term; both are kept so the rule reads
as written in the plan. Test: `server/tests/phantomBidUniverse.test.js`.
