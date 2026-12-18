"use strict";
module.exports = {
  key:"salvage", planOrder:25, emitOrder:65, shipsPerFlight:3,
  planShips(target,{quantiseShips}) { return quantiseShips(target,0.04,3); },
  bands:[{group:"salvageStandard", rung:1}], assignment:"salvage",
  routePool:({networkSpecs})=>networkSpecs.network,
  logisticsRouted:false,
};
