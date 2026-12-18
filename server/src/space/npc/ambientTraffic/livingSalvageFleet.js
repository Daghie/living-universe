"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");
const { pendingError } = require("../../../_secondary/persistencePending");
const path = require("node:path");
const assignments = require(path.join(__dirname,"livingFlightAssignments"));

function createPort(d) {
  const flightFor = job => d.state().flights[job.flightID];
  const carrierFor = flight => d.actors(flight).find(a=>a.role === "salvager");
  function setCargo(flight, outputs) {
    const actor = carrierFor(flight);
    if (!actor) throw Error("SALVAGE_CARRIER_MISSING");
    const rows = outputs.map(item=>({...item,flagID:5,singleton:false,cargoPurpose:"salvage_return"}));
    for (const saved of [flight.missionJourney?.hulls?.[actor.actorID],flight.journeyHullState?.[actor.actorID]]) {
      if (saved) saved.cargo = [...(saved.cargo || []).filter(r=>r.cargoPurpose!=="salvage_return"),...rows];
    }
    if (flight.materialized && actor.liveEntityID && d.store) {
      for (const row of d.store.listNativeCargoForEntity(actor.liveEntityID)) {
        if (row.cargoPurpose === "salvage_return") d.store.removeNativeCargo(row.cargoID);
      }
      for (const row of rows) {
        const allocated = d.store.allocateCargoID({transient:true});
        if (!allocated.success) throw Error("SALVAGE_CARGO_ALLOCATION_FAILED");
        const result=d.store.upsertNativeCargo({...row,cargoID:allocated.data,entityID:actor.liveEntityID,
          ownerID:actor.pilot?.characterID,transient:true},{transient:true});
        if (!result.success) throw Error("SALVAGE_CARGO_LOAD_FAILED");
      }
    }
  }
  function target(site) {
    const wrecks = d.wrecks();
    const wreck = wrecks.find(w => site.wrecks.some(v =>
      Number(v.wreckID) === Number(w.wreckID) || (v.sourceEntityID && Number(v.sourceEntityID) === Number(w.sourceEntityID))));
    if (wreck?.position) {
      for (const victim of site.wrecks) {
        const match = wrecks.find(w=>victim.sourceEntityID && Number(w.sourceEntityID)===Number(victim.sourceEntityID));
        if (match) victim.wreckID=match.wreckID;
      }
      return {systemID:site.systemID,anchorID: wreck.wreckID,position:{...wreck.position}};
    }
    const anchor = d.world.getStaticSceneForSystem(site.systemID).find(a=>Number(a.itemID)===Number(site.anchorID));
    return anchor?.position ? {systemID:site.systemID,anchorID:anchor.itemID,position:{...anchor.position}} : null;
  }
  return {
    claim(site,now) {
      const ownerID=`salvage:${site.siteID}`;
      if (Number(site.capsuleerHoldUntilMs) > now || d.isTaskHeld?.(ownerID)) return null;
      const existing=Object.values(d.state().flights).find(f=>f.missionJourney?.ownerID===ownerID);
      if(existing) return {flightID:existing.flightID,corporationID:existing.homeCorporationID,stationID:existing.operationalBaseStationID||existing.homeStationID,ownerID};
      const destination=target(site);
      if(!destination) {site.lastError="SALVAGE_WRECK_POSITION_UNAVAILABLE";return null;}
      const choices=Object.values(d.state().flights).filter(f=>f.family==="salvage"&&f.phase==="docked"&&
        !f.salvageManifest&&assignments.unreserved(f)&&d.ready(f));
      choices.sort((a,b)=>Number(b.currentSystemID===site.systemID)-Number(a.currentSystemID===site.systemID)||a.flightID.localeCompare(b.flightID));
      // I4: not while a fight is on the site or a hostile player is on its grid (memory-only answer,
      // rechecked at the port's own deadline; nothing is written to the site row).
      const hold = choices.length ? d.guard?.(site,destination,choices[0],now) : null;
      if (hold) {
        if (!hold.cached) d.logDeferred?.(site,choices[0],hold);
        return null;
      }
      for(const flight of choices) {
        flight.salvageSite=destination;
        const result=d.journeys.assign(flight.flightID,{ownerID,kind:"salvage",destination},now);
        if(!result.success){delete flight.salvageSite;continue;}
        d.mark(flight);
        return {flightID:flight.flightID,corporationID:flight.homeCorporationID,
          stationID:flight.missionJourney.home.anchorID,ownerID};
      }
      site.lastError="SALVAGE_FLEET_UNAVAILABLE";
      return null;
    },
    status(job) {
      const flight=flightFor(job);
      if(!flight) return "lost";
      const j=flight.missionJourney?.ownerID===job.ownerID?flight.missionJourney:null;
      const last=flight.lastMissionJourney?.ownerID===job.ownerID?flight.lastMissionJourney:null;
      const carrier=carrierFor(flight);
      if (!carrier || carrier.capsuleerRecovery || carrier.capsuleerDetached || [...(j?.casualties||[]),...(last?.casualties||[])].includes(carrier.actorID) ||
        (carrier.liveEntityID && carrier.lastRecordedLossEntityID===carrier.liveEntityID))return "lost";
      // Survivors waiting on reinforcements: the group record owns the flight.
      if (flight.capsuleerGroupRecovery) return "crew_recovery";
      return j?.status || last?.status || "lost";
    },
    load(job,outputs) {
      const flight=flightFor(job);
      if(!flight)return [];
      // One Cormorant carries the manifest. Its unfitted base hold is 450 m3;
      // reserve half for existing equipment and never overfill it with salvage.
      let room=225;
      const cargo=[];
      for(const item of outputs){const good=d.catalog.getGood(item.typeID);if(!good)continue;
        const quantity=Math.min(item.quantity,Math.floor(room/Math.max(0.01,good.volume)));
        if(quantity>0){cargo.push({...item,quantity});room-=quantity*Math.max(0.01,good.volume);}}
      setCargo(flight,cargo);
      flight.salvageManifest={jobID:job.jobID,outputs:cargo};d.mark(flight);return cargo;
    },
    returnHome(job,now) {return d.journeys.returnHome(job.flightID,job.ownerID,now);},
    release(job,now) {
      const flight=flightFor(job);if(!flight)return;
      setCargo(flight,[]);
      delete flight.salvageManifest;delete flight.salvageSite;
      if(flight.missionJourney?.ownerID===job.ownerID)d.journeys.returnHome(flight.flightID,job.ownerID,now);
      d.mark(flight);
    },
  };
}

async function process(state,stockMap,d,now) {
  state.salvageSites ||= {};state.salvageJobs ||= {};state.metrics ||= {};
  const count = key => { state.metrics[key]=(Number(state.metrics[key])||0)+1; };
  const closed = new Set(["completed","lost","failed","exhausted"]);
  // Timer-only jobs from an older save cannot stand in for a physical fleet.
  // Preserve the historical record, but release unclaimed wrecks for dispatch.
  for (const job of Object.values(state.salvageJobs)) if(!job.flightID&&!closed.has(job.status)) {
    job.status="failed";job.completedAtMs=now;job.lastError="SALVAGE_FLEET_MIGRATION";
    const site=state.salvageSites[job.siteID];
    if(site) {site.status=job.outputs?.length?"exhausted":"available";site.assignedJobID=null;}
  }
  let active=Object.values(state.salvageJobs).filter(j=>!closed.has(j.status)).length;
  let started=0;
  for(const site of Object.values(state.salvageSites)) {
    try {
      if(site.status!=="available"||Number(site.capsuleerHoldUntilMs)>now||started>=6||active>=48)continue;
      if(now-Number(site.createdAtMs||now)>7*86400000) {site.status="exhausted";site.completedAtMs=now;continue;}
      const claim=d.fleets.claim(site,now);if(!claim)continue;
      const firstID=`fleet:${site.siteID}`;
      site.attemptNumber = Math.max(Number(site.attemptNumber) || 0, state.salvageJobs[firstID] ? 1 : 0) + 1;
      const jobID=site.attemptNumber===1?firstID:`${firstID}:${site.attemptNumber}`;
      state.salvageJobs[jobID]={jobID,siteID:site.siteID,...claim,destinationStationID:claim.stationID,
        status:"outbound",createdAtMs:now,outputs:[],creditedTypeIDs:[]};
      site.status="assigned";site.assignedJobID=jobID;started++;active++;count("salvageJobsCreated");
    } catch (error) {
      failItem(state, "salvageRecovery", site, error, now, d.reportFailure);
    }
  }
  for(const job of Object.values(state.salvageJobs)) {
    try {
      if(!job.flightID||closed.has(job.status))continue;
      const site=state.salvageSites[job.siteID];if(!site)continue;
      const status=d.fleets.status(job);
      if(status==="crew_recovery")continue;
      if(status==="lost"&&job.status!=="delivery_pending") {
        job.status="lost";job.outputs=[];job.completedAtMs=now;
        // Already claimed wrecks stay claimed. Unclaimed wrecks may be offered
        // again after the dead pilot's task hold, under a new job/credit token.
        site.capsuleerHoldUntilMs = Math.max(Number(site.capsuleerHoldUntilMs) || 0, now + 3600000);
        site.status=job.claimed ? "exhausted" : "available";site.assignedJobID=null;
        if (job.claimed) site.completedAtMs=now;
        d.fleets.release(job,now);count("salvageFleetsLost");continue;
      }
      if(job.status==="outbound"&&status==="arrived") {
        job.status="recovering";job.recoveryCompletesAtMs=now+site.recoveryMs;
      }
      if(job.status==="recovering"&&now>=job.recoveryCompletesAtMs&&status==="arrived") {
        const claimed=job.claimed || d.claimSite(site,job,now);
        job.claimed=claimed;
        const recovered=new Set(claimed.recoveredActorIDs||[]),totals=new Map();
        for(const wreck of site.wrecks)if(recovered.has(wreck.actorID))for(const item of wreck.salvage||[])
          totals.set(item.typeID,(totals.get(item.typeID)||0)+item.quantity);
        job.outputs=d.fleets.load(job,[...totals].map(([typeID,quantity])=>({typeID,quantity})));
        job.status="returning";
        state.metrics.salvageWrecksRecovered=(state.metrics.salvageWrecksRecovered||0)+recovered.size;
      }
      if(job.status==="returning") {
        if(status!=="returned") { d.fleets.returnHome(job,now);continue; }
        job.status="delivery_pending";
        // The returned cargo is frozen before any credit. A restart retries the
        // same job/type tokens, even if the fleet is assigned another task later.
      }
      if(job.status!=="delivery_pending")continue;
      if (await d.checkpoint(now, job) !== true) throw Error("SALVAGE_CHECKPOINT_FAILED");
      const station=d.getStation(job.destinationStationID);
      if(!station) throw Error("SALVAGE_DESTINATION_UNAVAILABLE");
      let owedFence=false;
      for(const item of job.outputs) {
        if(job.creditedTypeIDs.includes(item.typeID))continue;
        const good=d.getGood(item.typeID);if(!good)continue;
        const result=await d.adjustStock({adjustmentID:`salvage-fleet:${state.createdAtMs}:${job.jobID}:${item.typeID}`,
          station,corporationID:job.corporationID,good,deltaQuantity:item.quantity,stockMap,reason:"Salvage fleet returned cargo",boundedStock:true});
        if(!result?.success) throw result?.error || Error("SALVAGE_DELIVERY_FAILED");
        // b31 P3c caller #1 (R18 B4 cross row): the credit is only in the cache while its stock fence is owed. creditedTypeIDs
        // is the economy table's proof that it landed, so it is pushed only when the mark is clear; the next pass replays the
        // same adjustmentID (idempotent) and pushes then. Every type is credited in this pass (the same caller type stacks on
        // its own mark), the pending-typed stop comes ONCE after the loop and is skipped by failItem (no STALLED).
        if(result.stockOwed) { owedFence=true; continue; }
        job.creditedTypeIDs.push(item.typeID);
        state.metrics.salvageUnitsRecovered=(state.metrics.salvageUnitsRecovered||0)+item.quantity;
      }
      if(owedFence) throw pendingError({pending:true},"SALVAGE_STOCK_FENCE_OWED");
      if(job.outputs.every(item=>job.creditedTypeIDs.includes(item.typeID))) {
        job.status="completed";job.completedAtMs=now;site.status="exhausted";site.completedAtMs=now;
        d.fleets.release(job,now);count("salvageJobsCompleted");count("salvageDepositsDelivered");
      }
    } catch (error) {
      failItem(state, "salvageRecovery", job, error, now, d.reportFailure);
    }
  }
  for(const [id,job] of Object.entries(state.salvageJobs)) if(closed.has(job.status)&&job.completedAtMs<now-7*86400000)delete state.salvageJobs[id];
  for(const [id,site] of Object.entries(state.salvageSites)) if(site.status==="exhausted"&&site.completedAtMs<now-7*86400000)delete state.salvageSites[id];
  return {created:started,active:Object.values(state.salvageJobs).filter(j=>!closed.has(j.status)).length};
}
const authority = {
  id:"salvage_fleet", ownsFlight:flight=>flight?.family==="salvage",
  holdDeparture(flight,now) {
    if(flight.missionJourney)return false;
    flight.nextTransitionAtMs=now+60000;
    flight.lastTransitionReason="salvage-fleet-awaiting-wrecks";
    return true;
  },
};
module.exports={createPort,process,authority};
