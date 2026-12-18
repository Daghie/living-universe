"use strict";
const path = require("node:path");
const empire = require(path.join(__dirname,"../../../services/corporation/empireEmployers"));
const { CORPORATIONS, FACTIONS } = require(path.join(__dirname,"livingUniverseAffiliations"));
const pirateIDs = new Set([FACTIONS.GURISTAS_PIRATES, FACTIONS.ANGEL_CARTEL,
  FACTIONS.BLOOD_RAIDER_COVENANT, FACTIONS.SANSHAS_NATION, FACTIONS.SERPENTIS].map(f=>f.factionID));
const pirates = Object.values(CORPORATIONS).filter(c=>pirateIDs.has(c.factionID))
  .map(c=>Object.freeze({...c,pirate:true,specialty:"mining",specialties:["mining"]}));
const EMPLOYERS=Object.freeze([...empire.EMPLOYERS,...pirates]);
const byID=new Map(EMPLOYERS.map(e=>[e.corporationID,e]));
module.exports={...empire,EMPLOYERS,getEmployer:id=>byID.get(Number(id))||null};
