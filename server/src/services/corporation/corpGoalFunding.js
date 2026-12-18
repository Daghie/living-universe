"use strict";

// ISK rewards for corporation projects.
//
// A reward is a fixed ISK amount per unit of progress
// (RewardPool.period = PAYMENT_PERIOD_CONTRIBUTION). The client checks the
// creator's *selected* corporation wallet division for
// perUnit * desiredProgress before it sends CreateRequest
// (corporation/client/goals/goalsController.py:420-428), and treats any create
// failure whose message contains "unable to reserve backing asset for the
// rewards specified" as 400 = insufficient funds, 403 = no access to that
// division, anything else = internal error (goalMessenger.py:233-242).
//
// Money flow, all journaled as refProjectPayouts (170), which the client
// renders as "{corp_name} Project - {project_name}" with a project link parsed
// from the description "goal_id=<uuid>:goal_name=<name>" and the
// corporation in referenceID (eve/common/script/util/walletEntryFormat.py:148):
//   create   corporation division  -> reservation  (perUnit * desiredProgress)
//   redeem   reservation           -> contributor  (perUnit * unclaimed units)
//   settle   reservation           -> same division (whatever was not earned),
//            once the goal is closed, completed, expired or deleted.
// No tax is taken on payouts.
//
// Every wallet movement first records an intent with a fixed idempotency key,
// so a crash between the wallet write and the goal write replays the same key
// instead of paying twice; the sweep finishes anything left half-done.

const crypto = require("crypto");
const database = require("../../gameStore");

const goals = require("./corpGoalsState");
const notices = require("./corpGoalNotices");

const JOURNAL_REF_PROJECT_PAYOUTS = 170;
const DEFAULT_ACCOUNT_KEY = 1000;
const MAX_ACCOUNT_KEY = 1006;
const RESERVE_ERROR_MESSAGE = "unable to reserve backing asset for the rewards specified";
const RESERVE_RETRY_AFTER_MS = 30 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const FUNDING_STATE = Object.freeze({
  RESERVING: "reserving",
  FUNDED: "funded",
  SETTLED: "settled",
});

const goalLocks = new Map();
let sweepTimer = null;
let sweepRunning = false;

function fail(errorMsg, extra = {}) {
  return { success: false, errorMsg, ...extra };
}

function getCorporationWallet() {
  return require("./corpWalletState");
}

function getCharacterWallet() {
  return require("../account/walletState");
}

// One wallet operation per goal at a time: two redeem clicks, or a redeem
// racing the settlement sweep, must not both build an intent from the same
// pre-payment state.
function withGoalLock(goalID, task) {
  const key = String(goalID || "").toLowerCase();
  const previous = goalLocks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  goalLocks.set(key, tail);
  tail.then(() => {
    if (goalLocks.get(key) === tail) {
      goalLocks.delete(key);
    }
  });
  return run;
}

// With the wallet authority in its own process, that process owns and has
// already committed the wallet tables (as walletState/corpWalletState assume
// when they skip their own flush); only a local wallet needs the flush here.
function flushWalletTables() {
  if (require("../account/walletCommandAuthority").isWalletAuthorityProcessEnabled()) {
    return;
  }
  const result = database.flushTablesSync([
    "characters",
    "corporationRuntime",
    "walletAuthorityState",
  ]);
  if (result && result.success === false) {
    throw new Error("CORP_GOAL_WALLET_FLUSH_PENDING");
  }
}

function perUnitCentsFromPools(rewardPools) {
  const pool = goals.normalizeRewardPools(rewardPools)[0];
  if (!pool || !pool.isk) {
    return 0;
  }
  const cents =
    Number(pool.isk.units || 0) * 100 +
    Math.round((Number(pool.isk.nanos) || 0) / 10000000);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : 0;
}

function journalDescription(goal) {
  return `goal_id=${goal.goalID}:goal_name=${goal.name || ""}`;
}

function resolveAccountKey(characterID) {
  let session = null;
  try {
    session = require("../chat/sessionRegistry").findSessionByCharacterID(characterID);
  } catch (error) {
    session = null;
  }
  const accountKey = Number(
    session && (session.corpAccountKey ?? session.corpaccountkey),
  );
  return Number.isInteger(accountKey) &&
    accountKey >= DEFAULT_ACCOUNT_KEY &&
    accountKey <= MAX_ACCOUNT_KEY
    ? accountKey
    : DEFAULT_ACCOUNT_KEY;
}

function canTakeFromDivision(corporationID, characterID, accountKey) {
  const {
    CORP_ROLE_DIRECTOR,
    getCorporationMemberRoleMask,
    getCorporationWalletDivisionTakeRole,
  } = require("./corporationRuntimeState");
  const roles = BigInt(getCorporationMemberRoleMask(corporationID, characterID) || 0);
  if ((roles & CORP_ROLE_DIRECTOR) === CORP_ROLE_DIRECTOR) {
    return true;
  }
  const takeRole = getCorporationWalletDivisionTakeRole(accountKey);
  return takeRole !== null && (roles & BigInt(takeRole)) === BigInt(takeRole);
}

function sumEarnedUnits(goal) {
  return Object.values(goal.contributors || {}).reduce(
    (sum, contributor) => sum + (Number(contributor && contributor.rewardTotal) || 0),
    0,
  );
}

async function reserveAsync(goalID) {
  return withGoalLock(goalID, async () => {
    const goal = goals.getGoal(goalID);
    if (!goal || !goal.funding) {
      return fail("GOAL_NOT_FOUND");
    }
    if (goal.funding.state !== FUNDING_STATE.RESERVING) {
      return { success: true };
    }
    const key = `corpgoal:${goal.goalID}:reserve`;
    const result = await getCorporationWallet().adjustCorporationWalletDivisionBalanceAsync(
      goal.corporationID,
      goal.funding.accountKey,
      -goal.funding.reservedCents / 100,
      {
        idempotencyKey: key,
        entryTypeID: JOURNAL_REF_PROJECT_PAYOUTS,
        referenceID: goal.corporationID,
        ownerID1: goal.corporationID,
        ownerID2: goal.corporationID,
        description: journalDescription(goal),
      },
      { commandID: key, source: "corporation-goal" },
    );
    if (!result || !result.success) {
      return result || fail("WALLET_ERROR");
    }
    flushWalletTables();
    goals.updateGoalState(goal.goalID, (draft) => {
      draft.funding.state = FUNDING_STATE.FUNDED;
      draft.funding.reservedAtMs = Date.now();
      return draft;
    });
    return { success: true };
  });
}

// Validates, creates the goal in RESERVING state, then takes the ISK. On a
// definite refusal (insufficient funds) the goal is removed again; on an
// ambiguous wallet failure it is left for the sweep, which replays the same
// idempotency key and so either finishes or cleanly abandons the reservation.
async function createFundedGoalAsync(characterID, payload = {}) {
  const perUnitCents = perUnitCentsFromPools(payload.reward_pools);
  const desiredProgress = Math.max(0, Math.trunc(Number(payload.desired_progress) || 0));
  const reservedCents = perUnitCents * desiredProgress;
  if (!perUnitCents || !desiredProgress || !Number.isSafeInteger(reservedCents)) {
    return fail(RESERVE_ERROR_MESSAGE, { statusCode: 400 });
  }
  const corporationID = goals.getCharacterCorporationID(characterID);
  if (!corporationID || !goals.canCharacterManageCorporationGoals(characterID, corporationID)) {
    return fail("CANNOT_MANAGE_GOALS", { statusCode: 403 });
  }
  const accountKey = resolveAccountKey(characterID);
  if (!canTakeFromDivision(corporationID, characterID, accountKey)) {
    return fail(RESERVE_ERROR_MESSAGE, { statusCode: 403 });
  }

  const created = goals.createGoal(characterID, payload, {
    funding: {
      state: FUNDING_STATE.RESERVING,
      assetID: crypto.randomUUID().toLowerCase(),
      accountKey,
      perUnitCents,
      reservedCents,
      paidCents: 0,
      refundedCents: 0,
      claimIntents: {},
    },
  });
  if (!created.success) {
    return created;
  }
  const goalID = created.data.goalID;
  let reserved = null;
  try {
    reserved = await reserveAsync(goalID);
  } catch (error) {
    reserved = fail(error.code || error.message || "WALLET_ERROR");
  }
  if (!reserved.success) {
    if (reserved.errorMsg === "INSUFFICIENT_FUNDS") {
      goals.removeGoal(goalID);
      return fail(RESERVE_ERROR_MESSAGE, { statusCode: 400 });
    }
    return fail(RESERVE_ERROR_MESSAGE, { statusCode: 500 });
  }
  return { success: true, data: goals.getGoal(goalID) };
}

async function redeemAsync(goalID, characterID) {
  return withGoalLock(goalID, async () => {
    let goal = goals.getGoal(goalID);
    if (!goal) {
      return fail("GOAL_NOT_FOUND");
    }
    if (!goal.funding || goal.funding.state === FUNDING_STATE.RESERVING) {
      return { success: true, data: { units: 0 } };
    }
    const key = String(Number(characterID) || 0);
    const contributor = goal.contributors[key];
    if (!contributor) {
      return { success: true, data: { units: 0 } };
    }
    let intent = goal.funding.claimIntents && goal.funding.claimIntents[key];
    if (!intent) {
      const units = Math.max(
        0,
        (Number(contributor.rewardTotal) || 0) - (Number(contributor.rewardRedeemed) || 0),
      );
      if (units <= 0) {
        return { success: true, data: { units: 0 } };
      }
      intent = {
        key: `corpgoal:${goal.goalID}:claim:${key}:${(Number(contributor.rewardRedeemed) || 0) + units}`,
        units,
        cents: units * goal.funding.perUnitCents,
      };
      goals.updateGoalState(goal.goalID, (draft) => {
        draft.funding.claimIntents = {
          ...(draft.funding.claimIntents || {}),
          [key]: intent,
        };
        return draft;
      });
    }
    const result = await getCharacterWallet().adjustCharacterBalanceAsync(
      Number(characterID),
      intent.cents / 100,
      {
        idempotencyKey: intent.key,
        entryTypeID: JOURNAL_REF_PROJECT_PAYOUTS,
        referenceID: goal.corporationID,
        ownerID1: goal.corporationID,
        ownerID2: Number(characterID),
        description: journalDescription(goal),
        requireExactCredit: true,
      },
      { commandID: intent.key, source: "corporation-goal" },
    );
    if (!result || !result.success) {
      return result || fail("WALLET_ERROR");
    }
    flushWalletTables();
    goal = goals.updateGoalState(goal.goalID, (draft) => {
      const summary = draft.contributors[key];
      if (summary) {
        summary.rewardRedeemed = (Number(summary.rewardRedeemed) || 0) + intent.units;
      }
      draft.funding.paidCents = (Number(draft.funding.paidCents) || 0) + intent.cents;
      if (draft.funding.claimIntents) {
        delete draft.funding.claimIntents[key];
      }
      return draft;
    });
    notices.publishRedeemed(goal, characterID, intent.units);
    return { success: true, data: { units: intent.units, amount: intent.cents / 100 } };
  });
}

// Returns what was reserved but never earned to the division it came from.
// Earned-but-unclaimed rewards stay claimable afterwards.
async function settleAsync(goalID) {
  return withGoalLock(goalID, async () => {
    const goal = goals.getGoal(goalID);
    if (!goal || !goal.funding || goal.funding.state !== FUNDING_STATE.FUNDED) {
      return { success: true };
    }
    if (goal.state === goals.GOAL_STATE.ACTIVE) {
      return { success: true };
    }
    let intent = goal.funding.refundIntent;
    if (!intent) {
      const cents =
        goal.funding.reservedCents -
        sumEarnedUnits(goal) * goal.funding.perUnitCents -
        (Number(goal.funding.refundedCents) || 0);
      intent = { key: `corpgoal:${goal.goalID}:refund`, cents: Math.max(0, cents) };
      goals.updateGoalState(goal.goalID, (draft) => {
        draft.funding.refundIntent = intent;
        return draft;
      });
    }
    if (intent.cents > 0) {
      const result = await getCorporationWallet().adjustCorporationWalletDivisionBalanceAsync(
        goal.corporationID,
        goal.funding.accountKey,
        intent.cents / 100,
        {
          idempotencyKey: intent.key,
          entryTypeID: JOURNAL_REF_PROJECT_PAYOUTS,
          referenceID: goal.corporationID,
          ownerID1: goal.corporationID,
          ownerID2: goal.corporationID,
          description: journalDescription(goal),
          requireExactCredit: true,
        },
        { commandID: intent.key, source: "corporation-goal" },
      );
      if (!result || !result.success) {
        return result || fail("WALLET_ERROR");
      }
      flushWalletTables();
    }
    goals.updateGoalState(goal.goalID, (draft) => {
      draft.funding.refundedCents = (Number(draft.funding.refundedCents) || 0) + intent.cents;
      draft.funding.state = FUNDING_STATE.SETTLED;
      delete draft.funding.refundIntent;
      return draft;
    });
    return { success: true, data: { refunded: intent.cents / 100 } };
  });
}

// Delete is only allowed with no progress (corpGoalsState.deleteGoal), so the
// whole reservation goes back before the record is removed.
async function deleteFundedGoalAsync(goalID, characterID) {
  const goal = goals.getGoal(goalID);
  if (!goal) {
    return fail("GOAL_NOT_FOUND");
  }
  if (!goals.canCharacterManageCorporationGoals(characterID, goal.corporationID)) {
    return fail("CANNOT_MANAGE_GOALS");
  }
  if (goal.currentProgress > 0 || sumEarnedUnits(goal) > 0) {
    return fail("GOAL_HAS_PROGRESS_OR_REWARDS");
  }
  if (goal.funding && goal.funding.state === FUNDING_STATE.RESERVING) {
    // Finish (or confirm the absence of) the reservation before refunding it.
    const reserved = await reserveAsync(goalID);
    if (!reserved.success && reserved.errorMsg === "INSUFFICIENT_FUNDS") {
      goals.removeGoal(goalID);
      return { success: true };
    }
    if (!reserved.success) {
      return reserved;
    }
  }
  if (goal.state === goals.GOAL_STATE.ACTIVE) {
    const closed = goals.closeGoal(goalID, characterID);
    if (!closed.success) {
      return closed;
    }
  }
  const settled = await settleAsync(goalID);
  if (!settled.success) {
    return settled;
  }
  goals.removeGoal(goalID);
  return { success: true };
}

async function sweepAsync() {
  if (sweepRunning) {
    return;
  }
  sweepRunning = true;
  try {
    const now = Date.now();
    for (const goal of goals.listAllGoals()) {
      try {
        if (goal.state === goals.GOAL_STATE.EXPIRED && !goal.expiredNoticeSent) {
          notices.publishExpired(goal);
          goals.updateGoalState(goal.goalID, (draft) => {
            draft.expiredNoticeSent = true;
            return draft;
          });
        }
        if (!goal.funding) {
          continue;
        }
        if (goal.funding.state === FUNDING_STATE.RESERVING) {
          if (now - (Number(goal.createdAtMs) || 0) >= RESERVE_RETRY_AFTER_MS) {
            const reserved = await reserveAsync(goal.goalID);
            if (!reserved.success && reserved.errorMsg === "INSUFFICIENT_FUNDS") {
              goals.removeGoal(goal.goalID);
            }
          }
          continue;
        }
        for (const characterID of Object.keys(goal.funding.claimIntents || {})) {
          await redeemAsync(goal.goalID, Number(characterID));
        }
        if (goal.state !== goals.GOAL_STATE.ACTIVE && goal.funding.state === FUNDING_STATE.FUNDED) {
          await settleAsync(goal.goalID);
        }
      } catch (error) {
        // Left for the next sweep; the intents make every retry safe.
      }
    }
  } finally {
    sweepRunning = false;
  }
}

function startSweep() {
  if (sweepTimer) {
    return;
  }
  sweepTimer = setInterval(() => {
    sweepAsync().catch(() => {});
  }, SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === "function") {
    sweepTimer.unref();
  }
}

module.exports = {
  FUNDING_STATE,
  JOURNAL_REF_PROJECT_PAYOUTS,
  RESERVE_ERROR_MESSAGE,
  createFundedGoalAsync,
  deleteFundedGoalAsync,
  perUnitCentsFromPools,
  redeemAsync,
  settleAsync,
  startSweep,
  sweepAsync,
};
