"use strict";

// Public-gateway notices for corporation projects. The client subscribes to
// these in corporation/client/goals/goalMessenger.py:44-54 and applies them
// to its cached goals:
//   - ContributedNotice is read as the RECEIVER's own contribution
//     (goalsController._on_goal_contribution -> goal.update_my_progress), so
//     it goes to the contributor only;
//   - ProgressedNotice / CompletedNotice / ExpiredNotice describe the goal and
//     go to every member of the corporation;
//   - CreatedNotice / ClosedNotice / DeletedNotice also go to the corporation,
//     and are the ONLY way the list changes: the client's Create/Close/Delete
//     response handlers (goalMessenger.py create_goal, close_goal, delete_goal)
//     just log success, so without them a new project stays invisible until
//     the window is reopened;
//   - RedeemedNotice reduces the receiver's unclaimed capacity, so it goes to
//     the redeemer only.

const path = require("path");

const {
  encodePayload,
  uuidStringToBuffer,
} = require(path.join(
  __dirname,
  "../../_secondary/express/gatewayServices/gatewayServiceHelpers",
));
const publicGatewayNotices = require(path.join(
  __dirname,
  "../../_secondary/express/publicGatewayNotices",
));
const {
  buildCorpGoalsProtoRoot,
} = require(path.join(
  __dirname,
  "../../_secondary/express/gatewayServices/corpGoalsProto",
));

let cachedTypes = null;

function getTypes() {
  if (cachedTypes) {
    return cachedTypes;
  }
  const root = buildCorpGoalsProtoRoot();
  cachedTypes = {
    contributed: root.lookupType("eve_public.goal.contribution.api.ContributedNotice"),
    progressed: root.lookupType("eve_public.goal.api.ProgressedNotice"),
    completed: root.lookupType("eve_public.goal.api.CompletedNotice"),
    redeemed: root.lookupType("eve_public.corporationgoal.api.RedeemedNotice"),
    expired: root.lookupType("eve_public.corporationgoal.api.ExpiredNotice"),
    created: root.lookupType("eve_public.goal.api.CreatedNotice"),
    closed: root.lookupType("eve_public.goal.api.ClosedNotice"),
    deleted: root.lookupType("eve_public.goal.api.DeletedNotice"),
  };
  return cachedTypes;
}

function publish(noticeTypeName, messageType, payload, targetGroup) {
  // null when the public gateway is not loaded in this process.
  const gateway = publicGatewayNotices.getPublicGateway();
  if (!gateway || typeof gateway.publishGatewayNotice !== "function") {
    return false;
  }
  gateway.publishGatewayNotice(
    noticeTypeName,
    encodePayload(messageType, payload),
    targetGroup,
  );
  return true;
}

function goalIdentifier(goalID) {
  return { uuid: uuidStringToBuffer(goalID) };
}

function timestampNow() {
  const ms = Date.now();
  return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1000000 };
}

function publishContributed(goal, characterID, previousProgress, currentProgress) {
  return publish(
    "eve_public.goal.contribution.api.ContributedNotice",
    getTypes().contributed,
    {
      timestamp: timestampNow(),
      contributor: { sequential: Number(characterID) || 0 },
      goal: goalIdentifier(goal.goalID),
      previous_progress: Number(previousProgress) || 0,
      current_progress: Number(currentProgress) || 0,
    },
    { character: Number(characterID) || 0 },
  );
}

function publishProgressed(goal) {
  return publish(
    "eve_public.goal.api.ProgressedNotice",
    getTypes().progressed,
    {
      goal: goalIdentifier(goal.goalID),
      current_progress: Number(goal.currentProgress) || 0,
    },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishCompleted(goal) {
  return publish(
    "eve_public.goal.api.CompletedNotice",
    getTypes().completed,
    { goal: goalIdentifier(goal.goalID) },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishExpired(goal) {
  return publish(
    "eve_public.corporationgoal.api.ExpiredNotice",
    getTypes().expired,
    { goal: goalIdentifier(goal.goalID) },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishCreated(goal, attributes) {
  return publish(
    "eve_public.goal.api.CreatedNotice",
    getTypes().created,
    { id: goalIdentifier(goal.goalID), goal: attributes },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishClosed(goal, characterID) {
  return publish(
    "eve_public.goal.api.ClosedNotice",
    getTypes().closed,
    {
      goal: goalIdentifier(goal.goalID),
      closer: { sequential: Number(characterID) || 0 },
    },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishDeleted(goal) {
  return publish(
    "eve_public.goal.api.DeletedNotice",
    getTypes().deleted,
    { goal: goalIdentifier(goal.goalID) },
    { corporation: Number(goal.corporationID) || 0 },
  );
}

function publishRedeemed(goal, characterID, units) {
  return publish(
    "eve_public.corporationgoal.api.RedeemedNotice",
    getTypes().redeemed,
    { goal: goalIdentifier(goal.goalID), quantity: Number(units) || 0 },
    { character: Number(characterID) || 0 },
  );
}

module.exports = {
  publishClosed,
  publishCompleted,
  publishContributed,
  publishCreated,
  publishDeleted,
  publishExpired,
  publishProgressed,
  publishRedeemed,
};
