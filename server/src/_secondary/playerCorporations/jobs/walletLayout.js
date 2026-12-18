"use strict";

// Which corp wallet each function pays from (owner order 57, 23 Nov 2026; design: internal-docs/reviewers/corp/
// DESIGN-corp-division-wallet-sharing-b32-20261123.md section 2). Any function may use any of the seven
// wallets, one wallet for all is allowed; a risky mix is warned about, never refused.
//
//   jobFees       industry job install fees (industryWorker, the quote in wiring)
//   wages         the wage paid per finished job (jobs/wages)
//   reprocessTax  the tax the corp funds for a member's reprocessing, and its return (jobs/reprocessTax)
//   opPayouts     the corp's share of an op's bounties and loot (playerCorpOps; money in)
//   taxIncome     the corp tax on members' idle-mining income (playerCorpSimulation; money in)
//
// A value is an account key 1000-1006 (1000 = Master wallet = wallet division 1; 1001 = Division 2 ...).
// The default is every function on the master wallet, as before, so an existing corp changes nothing.
// Stored per corp in the planning table at /walletLayout/<corpID> (a sharded row group in sqliteStore).
// The Blueprint Fund keeps its own setting (jobs/blueprintFund.js); programs and recruitment their own pickers.

const PLANNING_TABLE = "playerCorpPlanning";
const MASTER_KEY = 1000;
const LAST_KEY = 1006;
const ROLES = Object.freeze(["jobFees", "wages", "reprocessTax", "opPayouts", "taxIncome"]);
const DEFAULT_LAYOUT = Object.freeze({ jobFees: MASTER_KEY, wages: MASTER_KEY, reprocessTax: MASTER_KEY, opPayouts: MASTER_KEY, taxIncome: MASTER_KEY });

// A wallet division 1-7 or an account key 1000-1006 -> the account key, or 0.
function accountKeyOf(value) {
  if (typeof value === "string" && value.trim() === "") return 0;
  const numeric = Number(value);
  if (!Number.isInteger(numeric)) return 0;
  const key = numeric >= 1 && numeric <= 7 ? MASTER_KEY + numeric - 1 : numeric;
  return key >= MASTER_KEY && key <= LAST_KEY ? key : 0;
}

// A full layout from a partial one, or null when a role or a wallet is not valid.
function normaliseLayout(value, base = DEFAULT_LAYOUT) {
  if (!value || typeof value !== "object") return null;
  const layout = { ...base };
  for (const [role, wallet] of Object.entries(value)) {
    if (!ROLES.includes(role) || wallet === undefined) return null;
    const key = accountKeyOf(wallet);
    if (!key) return null;
    layout[role] = key;
  }
  return Object.freeze(layout);
}

// Risks of a layout as stable codes (never a refusal). fundDivision: the Blueprint Fund's division (2-7; 1 is the
// master wallet and never warns), when known.
//   WALLET_ONE_FOR_ALL  every function pays from one division wallet (all on the master is today's default: no warning)
//   WALLET_IS_FUND      a function pays from the wallet the Blueprint Fund sets its ISK aside in
function warningsOf(layout, { fundDivision = 0 } = {}) {
  const out = [];
  if (!layout) return out;
  const keys = ROLES.map((role) => layout[role]);
  if (keys.every((key) => key === keys[0]) && keys[0] !== MASTER_KEY) out.push("WALLET_ONE_FOR_ALL");
  const fund = Number(fundDivision) >= 2 ? MASTER_KEY + Number(fundDivision) - 1 : 0;
  if (fund && keys.includes(fund)) out.push("WALLET_IS_FUND");
  return out;
}

function createWalletLayout(deps = {}) {
  const { getCorporationRecord } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createWalletLayout requires getCorporationRecord");
  const repo = deps.repo || null;
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();

  function layoutOf(corporationID) {
    const corpID = Math.trunc(Number(corporationID)) || 0;
    if (cache.has(corpID)) return cache.get(corpID);
    let layout = DEFAULT_LAYOUT;
    let sure = true;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/walletLayout/${corpID}`);
        if (result && result.success === true && result.data) {
          layout = normaliseLayout(result.data.layout) || DEFAULT_LAYOUT;
        } else if (result && result.success === false && !["ENTRY_NOT_FOUND", "NOT_FOUND", "TABLE_NOT_FOUND"].includes(result.errorMsg)) {
          sure = false; // unreadable: the master wallet for now, asked again
        }
      } catch (error) {
        if (log) log.warn(`[jobs] wallet layout unreadable corp=${corpID}: ${error.message}`);
        sure = false;
      }
    }
    if (sure) cache.set(corpID, layout);
    return layout;
  }

  // The account key a function pays from. An unknown role is a bug: it throws.
  function keyFor(corporationID, role) {
    if (!ROLES.includes(role)) throw new TypeError(`unknown wallet role ${role}`);
    return layoutOf(corporationID)[role];
  }

  // CEO only. request: { corporationID, characterID, layout: { role: wallet } }.
  function setLayout(request = {}) {
    const corpID = Math.trunc(Number(request.corporationID)) || 0;
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if ((Math.trunc(Number(request.characterID)) || 0) !== (Math.trunc(Number(corporation.ceoID)) || 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    const layout = normaliseLayout(request.layout, layoutOf(corpID));
    if (!layout) return { success: false, errorMsg: "PLAYER_CORP_WALLETS_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/walletLayout/${corpID}`, { layout: { ...layout }, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_WALLETS_NOT_SAVED" };
      } catch (error) {
        if (log) log.warn(`[jobs] wallet layout not saved corp=${corpID}: ${error.message}`);
        return { success: false, errorMsg: "PLAYER_CORP_WALLETS_NOT_SAVED" };
      }
    }
    cache.set(corpID, layout);
    return { success: true, data: { layout: { ...layout }, warnings: warningsOf(layout, { fundDivision: request.fundDivision }) } };
  }

  return Object.freeze({ keyFor, layoutOf, setLayout, warningsFor: (corporationID, options) => warningsOf(layoutOf(corporationID), options) });
}

module.exports = { DEFAULT_LAYOUT, MASTER_KEY, ROLES, accountKeyOf, createWalletLayout, normaliseLayout, warningsOf };
