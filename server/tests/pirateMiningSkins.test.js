"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateMiningSkins } = require("../src/_secondary/pirateMiningSkins");

test("pirate miners and their foreman use hull-compatible faction skins", () => {
  let lookups = 0;
  const skins = {
    1: { skinID: 1, internalName: "Hulk Guristas Industrial Livery", shipTypeIDs: [10] },
    2: { skinID: 2, internalName: "Orca Guristas Industrial Livery", shipTypeIDs: [20] },
    3: { skinID: 3, internalName: "Hulk Angel Industrial Livery", shipTypeIDs: [10] },
  };
  const apply = createPirateMiningSkins({ factionKeyForID: id => ({ 5: "guristas", 6: "angels", 7: "serpentis" })[id],
    getShipTypeCatalogEntry: type => { lookups++; return { skinIDs: type === 10 ? [3, 1] : [2] }; },
    getSkinCatalogEntry: id => skins[id], getSkinMaterialSetIDForSkin: id => 100 + id });
  const flight = { pirateMining: { resource: "moon" }, homeFactionID: 5, doctrineFactionKey: "caldari" };
  const ships = [{ typeID: 10 }, { typeID: 10 }, { typeID: 20 }];
  apply(flight, ships);
  assert.deepEqual(ships.map(s => s.skinMaterialSetID), [101, 101, 102]);
  apply(flight, [{ typeID: 10 }, { typeID: 20 }]);
  assert.equal(lookups, 2, "one static catalog lookup per faction and hull, including rematerialization");
  const angel = { typeID: 10 };
  apply({ ...flight, homeFactionID: 6 }, [angel]);
  assert.equal(angel.skinMaterialSetID, 103);
  const absent = { typeID: 10, skinMaterialSetID: 99 };
  apply({ ...flight, homeFactionID: 7 }, [absent]);
  assert.equal(absent.skinMaterialSetID, 99, "an absent faction skin preserves the hull's appearance");
  const incompatible = { typeID: 30 };
  apply(flight, [incompatible]);
  assert.equal(incompatible.skinMaterialSetID, undefined);
  const empire = { typeID: 10 };
  apply({ homeFactionID: 5 }, [empire]);
  assert.equal(empire.skinMaterialSetID, undefined);
});

test("the generated catalog resolves all four available ORE faction liveries", t => {
  const fs = require("node:fs"), path = require("node:path");
  const file = path.resolve(__dirname, "../../_local/gameStore/data/shipCosmeticsCatalog/data.json");
  if (!fs.existsSync(file)) return t.skip("generated ship cosmetics catalog absent");
  const catalog = JSON.parse(fs.readFileSync(file, "utf8"));
  const apply = createPirateMiningSkins({ factionKeyForID: id => id,
    getShipTypeCatalogEntry: id => catalog.shipTypesByTypeID[id],
    getSkinCatalogEntry: id => catalog.skinsBySkinID[id],
    getSkinMaterialSetIDForSkin: id => catalog.skinsBySkinID[id].material.materialSetID });
  for (const faction of ["angels", "blood", "guristas", "sanshas"]) {
    for (const hull of ["Hulk", "Mackinaw", "Skiff", "Orca"]) {
      const hullSkin = Object.values(catalog.skinsBySkinID).find(s => s.internalName.startsWith(`${hull} `));
      assert.ok(hullSkin, hull);
      const ship = { typeID: hullSkin.shipTypeIDs[0] };
      apply({ pirateMining: {}, homeFactionID: faction }, [ship]);
      assert.ok(ship.skinMaterialSetID > 0, `${faction} ${hull}`);
    }
  }
});
