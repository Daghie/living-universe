"use strict";
// A second owner exercises composition independently of any production feature.
const owns = row => row?.workforceSource === "manufacturer_research";
const testOwner = {
  id:"test-owner", ownsFlight:owns, ownsActor:owns,
  hidesFromPopulation:true, suppliesOwnHulls:true, handlesOwnConflictLoss:true,
  restoreState(previous,next) {
    for(const key of ["actors","flights"])for(const [id,row] of Object.entries(previous[key]||{}))if(owns(row))next[key][id]=row;
    next.manufacturerJourneys=previous.manufacturerJourneys;
    return next;
  },
};
module.exports={testOwner};
