"use strict";

// Active campaigns raise demands for what they are burning through.

module.exports = {
  id: "campaignDemand",
  order: 150,
  requires: ["processCampaignDemands"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, workBudget }) {
    return port.processCampaignDemands(pass.get("stockMap"), nowMs, workBudget);
  },
};
