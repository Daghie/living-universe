"use strict";

/**
 * The public gateway notice an academy ship pilot receives when the server
 * declines an action: eve_public.academy.ships.api.DeclinedNotice{reason}
 * (protos/eve_public/academy/ships/api/notices.proto). The client shows the
 * dialog its academyships/client/exit_block.py picks for the reason, and for a
 * travel decline also conversation 4273 and an ExitAttempted event.
 */

const path = require("path");
const protobuf = require("protobufjs");

const publicGatewayNotices = require(path.join(
  __dirname,
  "../../_secondary/express/publicGatewayNotices",
));
const { DECLINED_REASON } = require("./academyShipRules");

const DECLINED_NOTICE_TYPE_NAME = "eve_public.academy.ships.api.DeclinedNotice";

let declinedNoticeType = null;

function getDeclinedNoticeType() {
  if (!declinedNoticeType) {
    const root = new protobuf.Root();
    const namespace = root.define("eve_public.academy.ships.api");
    namespace.add(new protobuf.Enum("DeclinedReason", {
      DECLINED_REASON_UNSPECIFIED: DECLINED_REASON.UNSPECIFIED,
      DECLINED_REASON_TRAVEL: DECLINED_REASON.TRAVEL,
      DECLINED_REASON_UNDOCK: DECLINED_REASON.UNDOCK,
      DECLINED_REASON_WARP: DECLINED_REASON.WARP,
      DECLINED_REASON_EJECT: DECLINED_REASON.EJECT,
      DECLINED_REASON_DRONE: DECLINED_REASON.DRONE,
    }));
    namespace.add(new protobuf.Type("DeclinedNotice").add(
      new protobuf.Field("reason", 1, "eve_public.academy.ships.api.DeclinedReason"),
    ));
    root.resolveAll();
    declinedNoticeType = root.lookupType(DECLINED_NOTICE_TYPE_NAME);
  }
  return declinedNoticeType;
}

/**
 * Tell one pilot an academy ship action was declined. Returns false when the
 * gateway is not loaded in this process (a headless test, say) or the pilot is
 * unknown; the decline itself stands either way.
 */
function publishDeclinedNotice(characterID, reason, options = {}) {
  const numericCharacterID = Math.trunc(Number(characterID)) || 0;
  if (numericCharacterID <= 0) {
    return false;
  }
  let publisher = options.publishGatewayNotice;
  if (typeof publisher !== "function") {
    const gateway = publicGatewayNotices.getPublicGateway();
    publisher = gateway && typeof gateway.publishGatewayNotice === "function"
      ? gateway.publishGatewayNotice
      : null;
  }
  if (!publisher) {
    return false;
  }
  // Required here, not at load, so the fitting and ship code can require this
  // package without pulling the gateway helpers in with it.
  const { encodePayload } = require(path.join(
    __dirname,
    "../../_secondary/express/gatewayServices/gatewayServiceHelpers",
  ));
  publisher(
    DECLINED_NOTICE_TYPE_NAME,
    encodePayload(getDeclinedNoticeType(), { reason: Number(reason) || 0 }),
    { character: numericCharacterID },
  );
  return true;
}

module.exports = {
  DECLINED_NOTICE_TYPE_NAME,
  publishDeclinedNotice,
};
