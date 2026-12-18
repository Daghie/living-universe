"use strict";
// Owner order 50 (owner-requested features ship ON) and the owner's 16 Dec 03:00 ruling: the courier jobs (pull request 772) default
// to a 50 percent share: half of a Distribution agent's offers are the new courier jobs, half the old freight/station couriers.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const schema = require("../src/config/schema/xeve.js");
const jobs = require("../src/_secondary/luMissions/courierJobs");

const row = schema.find((entry) => entry.key === "luMissionsCourierJobsSharePercent");

test("luMissionsCourierJobsSharePercent ships at 50 (0-100)", () => {
  assert.ok(row, "setting exists");
  assert.equal(row.defaultValue, 50);
  assert.equal(row.minValue, 0);
  assert.equal(row.maxValue, 100);
  const text = row.description.join(" ");
  for (const kind of ["Hot Cargo", "Rush Order", "The Tail", "Long Haul", "Blockade Run"]) assert.ok(text.includes(kind), `description names ${kind}`);
});

test("at the default share a Distribution agent offers BOTH kinds: new courier jobs and the old freight/station couriers", () => {
  const agent = { agentID: 3000001 };
  const courier = jobs.createCourierJobs({
    agentIndex: { get: () => ({ agentID: agent.agentID, kind: "courier", level: 3, band: "highsec" }) },
    itemVolume: () => 0.5,
    settings: () => ({ sharePercent: row.defaultValue }),
    rewardsFor: () => ({ isk: 13800, bonusIsk: 17000 }),
    rewardMultiplier: () => 1,
  });
  let jobOffers = 0;
  let stockOffers = 0;
  for (let i = 0; i < 400; i += 1) {
    if (courier.offer(agent, 140000001, 0)) jobOffers += 1; else stockOffers += 1;
  }
  assert.ok(jobOffers > 0, "some offers are new courier jobs");
  assert.ok(stockOffers > 0, "some offers are left to the freight/station couriers (red when the default is 100)");
  assert.ok(jobOffers >= 140 && jobOffers <= 260, `about half are courier jobs (${jobOffers} of 400)`);
});
