"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "./factionProductionOwners"));
const money = value => Math.round(Number(value || 0) * 100) / 100;
const fields = ["cashISK", "escrowISK", "spentISK", "unitsBought", "startingCapitalISK", "warSubsidyISK"];
const treasury = require(path.join(__dirname, "../../../_secondary/factionMarkets/treasury"));

function accountFor(procurement, corporationID) {
  const corporation = procurement.corporations[String(corporationID)];
  return corporation?.fundingFactionID ? procurement.factions?.[corporation.fundingFactionID] : corporation || null;
}

function ensureAccount(procurement, corporationID, startingCapitalISK, nowMs, openingGrantISK = 0) {
  if (procurement.factionInitialFundingAllowed === undefined) {
    procurement.factionInitialFundingAllowed = Object.keys(procurement.corporations).length === 0;
  }
  const employer = employers.getEmployer(corporationID);
  if (!employer) return null;
  procurement.factions ||= {};
  let account = procurement.factions[employer.factionID];
  if (!account) {
    const existing = Object.values(procurement.corporations).filter(c =>
      employers.getEmployer(c.corporationID)?.factionID === employer.factionID && !c.fundingFactionID);
    account = { factionID: employer.factionID, createdAtMs: nowMs, updatedAtMs: nowMs,
      fundingPolicy: "recorded-subsidy", fundingEvents: [] };
    for (const field of fields) account[field] = money(existing.reduce((sum, c) => sum + Number(c[field] || 0), 0));
    // Merged balances are the ledger's baseline; anything added below is a source.
    treasury.ensureLedger(account, nowMs);
    // An existing economy receives no fresh capital because its employer IDs
    // changed. Preservation of old stock-corporation accounts is a migration.
    if (procurement.factionInitialFundingAllowed && !(openingGrantISK > 0)) {
      // The old rule overwrites any merged cash with the starting capital; the
      // ledger records the difference either way rather than hiding it.
      const change = treasury.cents(money(startingCapitalISK)) - treasury.cents(account.cashISK);
      if (change >= 0) treasury.noteSource(account, "startingGrant", change, nowMs);
      else treasury.noteSink(account, "loss", -change, nowMs);
      account.cashISK = account.startingCapitalISK = money(startingCapitalISK);
      account.fundingEvents.push({ kind: "initial-capital", amountISK: account.cashISK, atMs: nowMs });
    }
    // #255 Q1: the one opening grant, at creation for an account made after boot.
    if (openingGrantISK > 0) {
      treasury.grantOpening(account, openingGrantISK, nowMs, { existingWorld: !procurement.factionInitialFundingAllowed });
    }
    procurement.factions[employer.factionID] = account;
    for (const corporation of existing) {
      for (const field of fields) corporation[field] = 0;
      corporation.fundingFactionID = employer.factionID;
    }
  }
  procurement.corporations[corporationID] ||= { corporationID, createdAtMs: nowMs };
  procurement.corporations[corporationID].fundingFactionID = employer.factionID;
  return account;
}

function recordFunding(account, amountISK, nowMs, reason) {
  if (!account.factionID || amountISK <= 0) return;
  (account.fundingEvents ||= []).push({ kind: "subsidy", amountISK, atMs: nowMs, reason });
  if (account.fundingEvents.length > 100) account.fundingEvents.shift();
}
function listAccounts(procurement) {
  return [...Object.values(procurement.corporations).filter(c => !c.fundingFactionID),
    ...Object.values(procurement.factions || {})];
}
module.exports = { accountFor, ensureAccount, recordFunding, listAccounts };
