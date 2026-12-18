"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { buildPirateBills } = require("./pirate-bills");

function fixture({ recipe = true, componentPrice = 10, cyclic = false, factionQuantity = 0, priceAnchor = 100000 } = {}) {
  const types = [{ typeID: 34, name: "Tritanium", basePrice: 4.25 },
    { typeID: 35, name: "Pyerite", basePrice: 21 }, { typeID: 36, name: "Mexallon", basePrice: 76 },
    { typeID: 100, name: "Component", basePrice: componentPrice }, { typeID: 200, name: "Advanced item" }];
  const fundedMaterials = [0.6,0.25,0.15].map((share,index)=>({typeID:[34,35,36][index],
    typeName:types[index].name,quantityPerRun:Math.ceil(priceAnchor*1000*0.82*share/[4.25,21,76][index])}));
  const goods = [{ typeID: 200, name: "Advanced item", priceAnchor,
    factionRecipe: { kind: "advanced", output: 1000, fundedMaterials } }];
  const definitions = recipe ? [{ blueprintTypeID: 201, activities: { manufacturing:
    { products: [{ typeID: 200, quantity: 4 }], materials: [{ typeID: 100, quantity: 12 }] } } }] : [];
  if (!componentPrice) definitions.push({ blueprintTypeID: 101, activities: { reaction:
    { products: [{ typeID: 100, quantity: 8 }], materials: [{ typeID: cyclic ? 100 : 34, quantity: 80 }] } } });
  return buildPirateBills({ types, definitions, goods, getGood: () => null,
    getFactionParts:()=>factionQuantity?[{typeID:100,typeName:"Component",quantityPerRun:factionQuantity}]:[],
    source: { fixture: true } });
}

test("native value is scaled before rounding when the legacy cap is higher", () => {
  const source = fixture(), entry = source.entries[200];
  assert.equal(entry.eveValueISK,30000);
  assert.equal(entry.mineralValueISK,30000);
  assert.equal(entry.rule,"recipe-value");
  assert.deepEqual(entry.materials.map(input=>input.quantityPerRun),[4236,358,60]);
});

test("subtract only the physically charged quantity at its saved value, with a zero floor", () => {
  const entry=fixture({factionQuantity:1000}).entries[200];
  assert.equal(entry.eveValueISK,30000);
  assert.equal(entry.factionPartValueISK,10000);
  assert.equal(entry.mineralValueISK,20000);
  assert.deepEqual(entry.materials.map(input=>input.quantityPerRun),[2824,239,40]);
  const zero=fixture({factionQuantity:4000}).entries[200];
  assert.equal(zero.status,"ready");
  assert.equal(zero.mineralValueISK,0);
  assert.deepEqual(zero.materials.map(input=>input.quantityPerRun),[0,0,0]);
});

test("an expensive native recipe keeps exactly the saved #223 bill", () => {
  const entry=fixture({priceAnchor:10}).entries[200];
  assert.equal(entry.mineralValueISK,30000);
  assert.equal(entry.legacyValueISK,8200);
  assert.equal(entry.legacyPriceAnchorISK,10);
  assert.equal(entry.billedValueISK,8200);
  assert.equal(entry.rule,"legacy-cap");
  assert.deepEqual(entry.materials,entry.legacyMaterials);
  assert.deepEqual(entry.materials.map(input=>input.quantityPerRun),[1158,98,17]);
});

test("zero basePrice uses apportioned reaction ingredients", () => {
  const source = fixture({componentPrice:0});
  assert.equal(source.prices[100].valueISK,42.5);
  assert.equal(source.prices[100].source,"apportioned component/reaction inputs");
  assert.equal(source.entries[200].eveValueISK,127500);
});

test("no native recipe and an unpriced cycle remain explicit fallbacks", () => {
  assert.equal(fixture({recipe:false}).entries[200].reason,"EVE_RECIPE_MISSING");
  const cyclic=fixture({componentPrice:0,cyclic:true}).entries[200];
  assert.equal(cyclic.reason,"EVE_VALUE_UNUSABLE");
  assert.deepEqual(cyclic.unpriced,[100]);
  assert.equal(cyclic.materials,undefined);
});

test("static catalog anchors take precedence over item basePrice", () => {
  const result=buildPirateBills({types:[{typeID:34,name:"Tritanium",basePrice:1},
    {typeID:35,name:"Pyerite",basePrice:21},{typeID:36,name:"Mexallon",basePrice:76}],
    definitions:[{blueprintTypeID:2,activities:{manufacturing:{products:[{typeID:1,quantity:1}],
      materials:[{typeID:34,quantity:10}]}}}],goods:[{typeID:1,name:"Fixture",priceAnchor:1000,
        factionRecipe:{kind:"advanced",output:1,fundedMaterials:[{typeID:34,quantityPerRun:116}]}}],
    getGood:id=>id===34?{priceAnchor:4.25}:null,getFactionParts:()=>[],source:{fixture:true}});
  assert.equal(result.entries[1].eveValueISK,42.5);
  assert.equal(result.prices[34].source,"LU static anchor");
});
