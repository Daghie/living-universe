"use strict";
const db=require("../../gameStore/tableRepository").createTableRepository("service:faction",{strict:true});
const model=require("./fwOpenModel");
const campaign=require("../seasons/campaignTrailCatalog");
const catalog=require("../seasons/gallenteFwCatalog");
const authority=require("./factionWarfareAuthority");
const {
  CORPORATION_TAX_CURRENCY,
  computeCorporationTax,
  isUnpayableCorporationTaxError,
  resolveCorporationTaxProfile,
}=require("../corporation/corporationTax");
const trail=()=>require("../seasons/campaignTrailRuntime");
const wallet=()=>require("../corporation/lpWalletState");
const read=authority.readState;
const write=authority.writeState;
const systemState=authority.systemState;
const VICTORY_POINTS=model.OPEN_POLICY.vp;
function receiptID(instance) {
  const instanceID = authority.positiveID(instance?.instanceID);
  if (instanceID === null) throw new Error("Invalid FW instance ID");
  return `fw-open-v1:${instanceID}`;
}
function readReceipt(id) {
  const receipt = db.read(authority.TABLE, `/state/receipts/${id}`).data;
  return receipt ? structuredClone(receipt) : null;
}
function getReceipt(instance) {
  return readReceipt(receiptID(instance));
}
function commit(instance,faction,characterIDs,now,policy=model.OPEN_POLICY) {
  const id = receiptID(instance), state = read();
  const ids=[...new Set(characterIDs)].filter(id=>Number.isSafeInteger(id)&&id>0);
  if(state.receipts[id]) {
    const existing=state.receipts[id];
    if(existing.systemID!==instance.solarSystemID || existing.faction!==faction ||
       JSON.stringify(existing.participants.map(p=>p.characterID).sort((a,b)=>a-b))!==JSON.stringify([...ids].sort((a,b)=>a-b)))
      throw new Error("FW completion identity conflict");
    return existing;
  }
  const system=systemState(instance.solarSystemID,state);
  const before=authority.getSystem(instance.solarSystemID,state);
  const issuerID=authority.getMilitiaCorporationID(faction);
  if(!system||!before?.potentialOccupierIDs.includes(faction)||!model.directionFor(faction,policy)||!ids.length||!issuerID) throw new Error("Invalid FW completion");
  const lp=model.reward(faction,system,ids.length,policy,before.adjacencyState);
  const { peekCharacterRecord } = require("../character/characterState");
  const participants=ids.map(characterID=>{
    const progress=!policy.noRewards&&campaign.isEnabled()&&faction===model.GALLENTE ? trail().getProgress(characterID):null;
    const step=progress&&catalog.getActiveStep(progress);
    const election=step&&!progress.fw?.readyAtMs
      ? {seasonID:campaign.SEASON_ID,candidateKey:progress.candidateKey,index:step.index}:null;
    if(!policy.noRewards) state.pending[characterID]={...state.pending[characterID],[id]:true};
    const character = peekCharacterRecord(characterID);
    const participant={characterID,lp,issuerID,election,
      corporationID: Number(character?.corporationID) || null, allianceID: Number(character?.allianceID) || null};
    if(policy!==model.OPEN_POLICY&&!policy.noRewards) {
      const tax=computeCorporationTax(resolveCorporationTaxProfile(characterID),CORPORATION_TAX_CURRENCY.LP,lp);
      Object.assign(participant,{lp:tax.net,grossLp:tax.gross,corpLpTax:tax.tax,corporationID:tax.corporationID||null});
    }
    return participant;
  });
  const replacementDelayMs = policy.replacementDelayMsByState?.[before.adjacencyState];
  const receipt={id,instanceID:instance.instanceID,systemID:instance.solarSystemID,faction,completedAtMs:now,
    ...(replacementDelayMs > 0 ? { replacementAtMs: now + replacementDelayMs } : {}),
    mode:faction===system.occupier ? "defence":"capture",archetypeID:Number(instance.archetypeID)||null,participants};
  state.receipts[id]=receipt;
  // Victory points and the immutable completion/outbox commit together.
  if(!policy.noRewards) authority.applyEmpireVictoryPoints(state,instance.solarSystemID,faction,
    authority.captureVictoryPoints(before,faction,policy.vp));
  write(state);
  try {require("./fwQueryPayloads").publishSystemChange(before,authority.getSystem(instance.solarSystemID,state));}
  catch(error) {require("../../utils/logger").warn(`[FW] Committed state awaits client refresh: ${error.message}`);}
  return receipt;
}
function reconcileProgress(session,progress) {
  const characterID=trail().getCharacterID(session);
  for(const id of Object.keys(db.read(authority.TABLE, `/state/pending/${characterID}`).data || {})) {
    const receipt=readReceipt(id), participant=receipt?.participants.find(p=>p.characterID===characterID);
    if(!participant) throw new Error("FW pending receipt missing");
    const key=id+":"+characterID;
    if(participant.corpLpTax>0) {
      const credit=wallet().adjustCorporationWalletLPBalance(participant.corporationID,participant.issuerID,participant.corpLpTax,{
        idempotencyKey:key+":corporation-tax",reason:"fw_reward_corporation_tax",
      });
      if(!credit.success) {
        if(!isUnpayableCorporationTaxError(credit.errorMsg)) throw new Error(`FW corporate LP settlement failed: ${credit.errorMsg}`);
        require("../../utils/logger").warn(`[FW] Corporation ${participant.corporationID} could not receive LP tax for ${key}: ${credit.errorMsg}`);
      }
    }
    const result=wallet().adjustCharacterWalletLPBalance(characterID,participant.issuerID,participant.lp,{
      idempotencyKey:key,changeType:"earned",...(participant.grossLp!=null?{grossEarned:participant.grossLp}:{}),
    });
    if(!result.success) throw new Error(`FW LP settlement failed: ${result.errorMsg}`);
    const flushed=db.flushTableSync("lpWallets");
    if(!flushed.success) throw new Error(`FW LP flush failed: ${flushed.errorMsg}`);
    // The completion receipt, rather than LP changes or a finished timer,
    // proves participation. Keep this outbox entry until progression is durable.
    const achievement=require("../achievement/achievementRuntime").recordFwComplexCompletion(characterID,{
      receiptID:receipt.id,solarSystemID:receipt.systemID,
    });
    if(!achievement?.success) throw new Error(`FW achievement settlement failed: ${achievement?.errorMsg||"WRITE_ERROR"}`);
    // A defence is also a "Defend Factional Warfare Complexes" outcome, for the militia whose complex it was.
    if(receipt.mode==="defence") {
      const defence=require("../achievement/achievementRuntime").recordFwComplexDefence(characterID,{
        receiptID:receipt.id,solarSystemID:receipt.systemID,factionID:receipt.faction,complexArchetypeID:receipt.archetypeID,
      });
      if(!defence?.success) throw new Error(`FW defence achievement settlement failed: ${defence?.errorMsg||"WRITE_ERROR"}`);
    }
    if(participant.election) {
      progress=progress||trail().getProgress(characterID);
      if(!progress.fwReceipts?.[id]) {
        const step=catalog.getActiveStep(progress), e=participant.election;
        const eligible=e&&e.seasonID===campaign.SEASON_ID&&step&&step.index===e.index&&progress.candidateKey===e.candidateKey&&!progress.fw?.readyAtMs;
        if(eligible) {
          progress.fw={...progress.fw,count:Math.min(step.count,(progress.fw?.count||0)+1)};
          if(progress.fw.count===step.count) progress.fw.readyAtMs=receipt.completedAtMs;
        }
        progress.fwReceipts={...progress.fwReceipts,[id]:true};
        trail().saveProgress(characterID,progress);
        if(eligible) {
          session.sendNotification?.("OnChallengeProgressUpdate","charid",[step.challengeID,progress.fw.count]);
          if(progress.fw.readyAtMs) session.sendNotification?.("OnChallengeRewardsGranted","charid",[step.challengeID]);
        }
      }
      // Also fence an already-visible marker on replay: a previous campaign
      // flush may have thrown after its tentative write reached the cache.
      const progressFlushed=db.flushTableSync("campaignTrailProgress");
      if(!progressFlushed?.success) throw new Error(`FW progression flush failed: ${progressFlushed?.errorMsg||"WRITE_ERROR"}`);
    }
    const state=read(); delete state.pending[characterID]?.[id];
    if(!Object.keys(state.pending[characterID]||{}).length) delete state.pending[characterID];
    write(state);
  }
}
function settle(receipt,sessions=[]) {
  for(const p of receipt.participants) {
    const session=sessions.find(s=>trail().getCharacterID(s)===p.characterID)||{characterID:p.characterID};
    reconcileProgress(session);
  }
}
function recoverPending() {
  for(const id of Object.keys(db.read(authority.TABLE, "/state/pending").data || {})) {
    try {reconcileProgress({characterID:Number(id)});}
    catch(error) {require("../../utils/logger").warn(`[FWOpen] Settlement for ${id} remains pending: ${error.message}`);}
  }
}
module.exports={read,systemState,getReceipt,commit,reconcileProgress,settle,recoverPending,VICTORY_POINTS};
