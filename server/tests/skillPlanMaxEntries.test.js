"use strict";

// Owner 19 Dec: a skill plan (personal and corporation) holds up to the xeve setting skillPlanMaxEntries
// (default 1000, 150..5000) instead of the stock 150. Only a client WRITE is refused above the cap; a stored
// plan over the cap loads, renames and lists even after the setting is lowered. Red on LU 1.0: 151/300/1000
// entries were refused ("exceeds 150"), and a lowered cap would make a stored plan throw on read.

require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../src/config");
const schema = require("../src/config/schema/xeve");
// The plan files take getSkillTypeByID from skillState when they load; give them one published skill so the test
// does not depend on the skillTypes reference table (absent here, every entry would normalize away).
require("../src/services/skills/skillState").getSkillTypeByID = (id) => (id === 3300 ? { typeID: 3300, published: true } : null);
const personal = require("../src/services/skills/plans/skillPlanState");
const corp = require("../src/services/skills/plans/corpSkillPlanState");

const SKILL = 3300; // Gunnery, published
const plan = (n) => Array.from({ length: n }, () => ({ typeID: SKILL, level: 1 }));
const CHAR = 90000101;
const CORP = 98000101;
function withCap(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(config, "skillPlanMaxEntries");
  const before = config.skillPlanMaxEntries;
  config.skillPlanMaxEntries = value;
  try { return fn(); } finally { if (had) config.skillPlanMaxEntries = before; else delete config.skillPlanMaxEntries; }
}

test("the schema default is 1000 and the setting is clamped 150..5000", () => {
  const row = schema.find((r) => r.key === "skillPlanMaxEntries");
  assert.ok(row, "schema row");
  assert.equal(row.defaultValue, 1000);
  assert.equal(row.minValue, 150);
  assert.equal(row.maxValue, 5000);
  assert.equal(personal.MAX_NUM_SKILLS, 1000, "old callers still get the default");
  assert.equal(config.skillPlanMaxEntries, 1000, "resolved default");
  withCap(10, () => assert.equal(personal.getSkillPlanMaxEntries(), 150));
  withCap(99999, () => assert.equal(personal.getSkillPlanMaxEntries(), 5000));
  withCap("junk", () => assert.equal(personal.getSkillPlanMaxEntries(), 1000));
});

for (const n of [151, 300, 1000]) {
  test(`a ${n}-entry plan is accepted, personal and corp, in order`, () => {
    const made = personal.createPersonalPlan(CHAR, { name: `p${n}`, description: "", requirements: plan(n) });
    assert.equal(made.requirements.length, n);
    assert.equal(personal.getPersonalPlan(CHAR, made.planID).requirements.length, n, "read back");
    const c = corp.createCorpPlan(CORP, { name: `c${n}`, description: "", requirements: plan(n) });
    assert.equal(c.requirements.length, n);
    assert.equal(corp.getCorpPlan(CORP, c.planID).requirements.length, n, "read back");
    const upd = corp.updateCorpPlan(CORP, c.planID, { requirements: plan(n) });
    assert.equal(upd.requirements.length, n);
  });
}

test("a write over the cap is refused and the message names the cap", () => {
  for (const make of [
    () => personal.createPersonalPlan(CHAR, { name: "x", description: "", requirements: plan(1001) }),
    () => corp.createCorpPlan(CORP, { name: "x", description: "", requirements: plan(1001) }),
  ]) {
    assert.throws(make, (e) => e.code === "SKILL_PLAN_TOO_MANY_REQUIREMENTS" && e.maxEntries === 1000 && /exceeds 1000 skill entries/.test(e.message));
  }
  withCap(200, () => {
    assert.throws(() => personal.createPersonalPlan(CHAR, { name: "y", description: "", requirements: plan(201) }), /exceeds 200 skill entries/);
    assert.throws(() => corp.createCorpPlan(CORP, { name: "y", description: "", requirements: plan(201) }), /exceeds 200 skill entries/);
    assert.equal(personal.createPersonalPlan(CHAR, { name: "z", description: "", requirements: plan(200) }).requirements.length, 200);
  });
});

test("an over-cap stored plan still loads, lists and renames after the setting is lowered; only a new write of it is refused", () => {
  const made = personal.createPersonalPlan(CHAR, { name: "big", description: "", requirements: plan(400) });
  const cmade = corp.createCorpPlan(CORP, { name: "bigc", description: "", requirements: plan(400) });
  withCap(150, () => {
    assert.equal(personal.getPersonalPlan(CHAR, made.planID).requirements.length, 400, "personal loads");
    assert.equal(corp.getCorpPlan(CORP, cmade.planID).requirements.length, 400, "corp loads");
    assert.ok(corp.listCorpPlans(CORP).some((p) => p.planID === cmade.planID));
    assert.equal(personal.updatePersonalPlan(CHAR, made.planID, { name: "renamed" }).requirements.length, 400, "rename keeps entries");
    assert.equal(corp.updateCorpPlan(CORP, cmade.planID, { name: "renamed" }).requirements.length, 400);
    assert.throws(() => personal.updatePersonalPlan(CHAR, made.planID, { requirements: plan(400) }), /exceeds 150 skill entries/);
    assert.throws(() => corp.updateCorpPlan(CORP, cmade.planID, { requirements: plan(400) }), /exceeds 150 skill entries/);
  });
});

// Owner 19 Dec: the refusal reason shows in game. The gateway 400 text is not shown by the client, so a refused
// cap write also sends the player a plain-text CustomNotify naming the real limit (personal and corp).
test("a refused cap write sends the player a CustomNotify naming the entry count and the limit", () => {
  const sessionRegistry = require("../src/services/chat/sessionRegistry");
  const corpColors = require("../src/services/corporation/corpColorsState");
  const corpRuntime = require("../src/services/corporation/corporationRuntimeState");
  corpColors.getCorporationIDForCharacter = (id) => (id === CHAR ? CORP : 0);
  corpRuntime.getCorporationMemberRoleMask = () => 1n; // director
  const { createSkillPlanGatewayService } = require("../src/_secondary/express/gatewayServices/skillPlanGatewayService");
  const { createCorpSkillPlanGatewayService } = require("../src/_secondary/express/gatewayServices/corpSkillPlanGatewayService");
  const sent = [];
  const realFind = sessionRegistry.findSessionByCharacterID;
  sessionRegistry.findSessionByCharacterID = (id) => (id === CHAR ? { sendNotification: (...a) => sent.push(a) } : null);
  try {
    const envelope = (type, n) => ({
      authoritative_context: { identity: { character: { sequential: CHAR } } },
      payload: { value: type.encode(type.fromObject({
        skill_plan: { name: "n", description: "", skill_requirements: Array.from({ length: n }, () => ({ skill_type: { sequential: SKILL }, level: 1 })) },
      })).finish() },
    });
    for (const [label, svc, name] of [
      ["personal", createSkillPlanGatewayService(), "eve_public.character.skill.plan.CreateRequest"],
      ["corp", createCorpSkillPlanGatewayService({}), "eve_public.corporation.skill.plan.CreateRequest"],
    ]) {
      const type = (label === "personal"
        ? require("../src/_secondary/express/gatewayServices/skillPlanProto").buildSkillPlanProtoRoot()
        : require("../src/_secondary/express/gatewayServices/corpSkillPlanProto").buildCorpSkillPlanProtoRoot()).lookupType(name);
      sent.length = 0;
      const res = svc.handleRequest(name, envelope(type, 1001));
      assert.equal(res.statusCode, 400, `${label}: gateway response unchanged`);
      assert.equal(sent.length, 1, `${label}: one notice`);
      assert.equal(sent[0][0], "OnRemoteMessage");
      assert.equal(sent[0][2][0], "CustomNotify");
      assert.equal(sent[0][2][1].entries[0][1].value, "Skill plan has 1001 entries; the limit is 1000.", label);
      sent.length = 0;
      assert.equal(svc.handleRequest(name, envelope(type, 5)).statusCode, 200, `${label}: a legal write sends no notice`);
      assert.equal(sent.length, 0);
    }
  } finally { sessionRegistry.findSessionByCharacterID = realFind; }
});

// Rule 15 (probe row from the B3 review): the notice is best effort. A dead session socket (sendNotification throws)
// must leave the gateway 400 reply unchanged, personal and corp. Mutant: remove the try/catch in the notice sender
// (skillPlanGatewayService) and the throw escapes handleRequest instead of the 400.
test("a throwing notice send never changes the gateway 400 reply (personal and corp)", () => {
  const sessionRegistry = require("../src/services/chat/sessionRegistry");
  const corpColors = require("../src/services/corporation/corpColorsState");
  const corpRuntime = require("../src/services/corporation/corporationRuntimeState");
  corpColors.getCorporationIDForCharacter = (id) => (id === CHAR ? CORP : 0);
  corpRuntime.getCorporationMemberRoleMask = () => 1n;
  const realFind = sessionRegistry.findSessionByCharacterID;
  let calls = 0;
  sessionRegistry.findSessionByCharacterID = (id) => (id === CHAR
    ? { sendNotification: () => { calls += 1; throw new Error("dead socket"); } } : null);
  try {
    const envelope = (type) => ({
      authoritative_context: { identity: { character: { sequential: CHAR } } },
      payload: { value: type.encode(type.fromObject({
        skill_plan: { name: "n", description: "", skill_requirements: Array.from({ length: 1001 }, () => ({ skill_type: { sequential: SKILL }, level: 1 })) },
      })).finish() },
    });
    for (const [label, svc, root, name] of [
      ["personal", require("../src/_secondary/express/gatewayServices/skillPlanGatewayService").createSkillPlanGatewayService(),
        require("../src/_secondary/express/gatewayServices/skillPlanProto").buildSkillPlanProtoRoot(), "eve_public.character.skill.plan.CreateRequest"],
      ["corp", require("../src/_secondary/express/gatewayServices/corpSkillPlanGatewayService").createCorpSkillPlanGatewayService({}),
        require("../src/_secondary/express/gatewayServices/corpSkillPlanProto").buildCorpSkillPlanProtoRoot(), "eve_public.corporation.skill.plan.CreateRequest"],
    ]) {
      const res = svc.handleRequest(name, envelope(root.lookupType(name)));
      assert.equal(res.statusCode, 400, `${label}: still the 400`);
    }
    assert.equal(calls, 2, "both sends were attempted");
  } finally { sessionRegistry.findSessionByCharacterID = realFind; }
});
